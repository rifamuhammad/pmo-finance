<script setup lang="ts">
/**
 * Master Karyawan untuk honorarium: gaji, unit, kelompok pos DRAUK, dan kontrak. Hanya Manajer Keuangan yang mengubah.
 * Juga sumber peserta perjalanan dinas, dan tempat menautkan akun login milik karyawan.
 * Banyak karyawan sekaligus lewat Impor Excel: template berisi data sekarang, NIP sebagai kunci.
 * Server tetap memeriksa. Aturan hitung (pajak, BPJS) ada di halaman Pengaturan.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute } from 'vue-router';
import { api, ApiClientError, downloadApiBlob } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import StateBanner from '../../components/StateBanner.vue';
import SearchSelect from '../../components/SearchSelect.vue';

/** Gaji, NIK, NPWP, dan rekening kosong (null) untuk yang bukan bagian keuangan, misalnya HRD. */
interface Employee {
  id: string;
  nip: string;
  nik: string | null;
  fullName: string;
  absenName: string | null;
  businessUnitId: string | null;
  businessUnit: { id: string; code: string; name: string } | null;
  department: string;
  position: string;
  employmentStatus: string;
  joinDate: string;
  exitDate: string | null;
  gaji: number | null;
  honorGroup: string;
  ikutBpjs: boolean;
  status: string;
  bankName: string | null;
  bankAccountNo: string | null;
  npwp: string | null;
  noKontrak: string | null;
  kontrakMulai: string | null;
  kontrakAkhir: string | null;
  userId: string | null;
  user: { id: string; fullName: string; email: string } | null;
}
interface Unit { id: string; code: string; name: string }
interface Akun { id: string; fullName: string; email: string; employeeId: string | null; employeeName: string | null }

const KELOMPOK = [
  { value: 'GM_MANAGER', label: 'General Manager dan Manager' },
  { value: 'KARYAWAN', label: 'Karyawan PMO' },
  { value: 'PEGAWAI_UT', label: 'Pegawai UT di PMO' },
];
const STATUS = [
  { value: 'ACTIVE', label: 'Aktif' },
  { value: 'ON_LEAVE', label: 'Cuti panjang' },
  { value: 'RESIGNED', label: 'Keluar' },
];
const kelompokLabel = (v: string) => KELOMPOK.find((k) => k.value === v)?.label ?? v;
const errMsg = (err: unknown, fallback: string) => (err instanceof ApiClientError ? err.message : fallback);

const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');

// ---------------- Karyawan ----------------
const rows = ref<Employee[]>([]);
const canManage = ref(false);
const lihatGaji = ref(false);
const units = ref<Unit[]>([]);
const akun = ref<Akun[]>([]);
const route = useRoute();
const search = ref('');
watch(() => route.query.q, (q) => { search.value = typeof q === 'string' ? q : ''; }, { immediate: true });
const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  return rows.value.filter((e) => !q || [e.fullName, e.absenName ?? '', e.nip, e.position, e.businessUnit?.code ?? ''].some((v) => v.toLowerCase().includes(q)));
});
const aktif = computed(() => rows.value.filter((e) => e.status !== 'RESIGNED'));

const formOpen = ref(false);
const formBusy = ref(false);
const formError = ref('');
const editId = ref<string | null>(null);
const blank = () => ({
  nip: '',
  nik: '',
  fullName: '',
  businessUnitId: '' as string,
  department: '',
  position: '',
  employmentStatus: 'CONTRACT',
  joinDate: '',
  exitDate: '',
  gaji: 0,
  honorGroup: 'KARYAWAN',
  ikutBpjs: true,
  status: 'ACTIVE',
  userId: '',
  bankName: '',
  bankAccountNo: '',
  npwp: '',
  noKontrak: '',
  kontrakMulai: '',
  kontrakAkhir: '',
});
const form = ref(blank());
type FieldKey = 'nip' | 'fullName' | 'position' | 'joinDate' | 'exitDate' | 'gaji' | 'nik' | 'noKontrak' | 'kontrakMulai' | 'kontrakAkhir';
/** Pesan per isian. Tampil di bawah isian sesudah isian itu ditinggalkan, atau sesudah tombol Simpan diklik. */
const formErrors = computed(() => {
  const e: Partial<Record<FieldKey, string>> = {};
  const f = form.value;
  if (!f.nip.trim()) e.nip = 'NIP wajib diisi.';
  else if (f.nip.trim().length < 3) e.nip = 'NIP minimal 3 karakter.';
  if (!f.fullName.trim()) e.fullName = 'Nama lengkap wajib diisi.';
  else if (f.fullName.trim().length < 3) e.fullName = 'Nama lengkap minimal 3 karakter.';
  if (f.position.trim().length < 2) e.position = 'Jabatan wajib diisi.';
  if (!f.joinDate) e.joinDate = 'Tanggal masuk wajib diisi.';
  if (f.exitDate && f.joinDate && f.exitDate < f.joinDate) e.exitDate = 'Tidak boleh sebelum tanggal masuk.';
  if (!(Number(f.gaji) > 0)) e.gaji = 'Gaji wajib diisi, lebih dari 0.';
  if (f.nik.trim() && !/^\d{16}$/.test(f.nik.trim())) e.nik = 'NIK harus 16 angka.';
  if (f.noKontrak.trim() && !f.kontrakMulai) e.kontrakMulai = 'Wajib diisi kalau ada nomor kontrak.';
  if (f.noKontrak.trim() && !f.kontrakAkhir) e.kontrakAkhir = 'Wajib diisi kalau ada nomor kontrak.';
  else if (f.kontrakMulai && f.kontrakAkhir && f.kontrakAkhir < f.kontrakMulai) e.kontrakAkhir = 'Tidak boleh sebelum mulai kontrak.';
  if (!f.noKontrak.trim() && (f.kontrakMulai || f.kontrakAkhir)) e.noKontrak = 'Isi nomor kontrak, atau kosongkan tanggal kontrak.';
  return e;
});
const touched = ref(new Set<FieldKey>());
const submitted = ref(false);
const touch = (k: FieldKey) => {
  if (!touched.value.has(k)) touched.value = new Set(touched.value).add(k);
};
const errOf = (k: FieldKey) => (submitted.value || touched.value.has(k) ? formErrors.value[k] ?? '' : '');
const FIELD_ID: Record<FieldKey, string> = {
  nip: 'k-nip', fullName: 'k-nama', position: 'k-jab', joinDate: 'k-masuk', exitDate: 'k-keluar', gaji: 'k-gaji',
  nik: 'k-nik', noKontrak: 'k-kontrak', kontrakMulai: 'k-kmulai', kontrakAkhir: 'k-kakhir',
};

function openForm(e?: Employee) {
  formError.value = '';
  touched.value = new Set();
  submitted.value = false;
  editId.value = e?.id ?? null;
  form.value = e
    ? {
        nip: e.nip,
        nik: e.nik ?? '',
        fullName: e.fullName,
        businessUnitId: e.businessUnitId ?? '',
        department: e.department,
        position: e.position,
        employmentStatus: e.employmentStatus,
        joinDate: e.joinDate,
        exitDate: e.exitDate ?? '',
        gaji: e.gaji ?? 0,
        honorGroup: e.honorGroup,
        ikutBpjs: e.ikutBpjs,
        status: e.status,
        userId: e.userId ?? '',
        bankName: e.bankName ?? '',
        bankAccountNo: e.bankAccountNo ?? '',
        npwp: e.npwp ?? '',
        noKontrak: e.noKontrak ?? '',
        kontrakMulai: e.kontrakMulai ?? '',
        kontrakAkhir: e.kontrakAkhir ?? '',
      }
    : blank();
  formOpen.value = true;
}

async function saveEmployee() {
  submitted.value = true;
  const bad = (Object.keys(FIELD_ID) as FieldKey[]).find((k) => formErrors.value[k]);
  if (bad) {
    document.getElementById(FIELD_ID[bad])?.focus();
    return;
  }
  formBusy.value = true;
  formError.value = '';
  const f = form.value;
  const body = {
    nip: f.nip.trim(),
    ...(f.nik.trim() ? { nik: f.nik.trim() } : {}),
    fullName: f.fullName.trim(),
    businessUnitId: f.businessUnitId || null,
    department: f.department.trim(),
    position: f.position.trim(),
    employmentStatus: f.employmentStatus,
    joinDate: f.joinDate,
    exitDate: f.exitDate || null,
    gaji: Number(f.gaji).toFixed(2),
    honorGroup: f.honorGroup,
    ikutBpjs: f.ikutBpjs,
    status: f.status,
    userId: f.userId || null,
    ...(f.bankName.trim() ? { bankName: f.bankName.trim() } : {}),
    bankAccountNo: f.bankAccountNo.trim() || null,
    npwp: f.npwp.trim() || null,
    ...(f.noKontrak.trim() ? { noKontrak: f.noKontrak.trim(), kontrakMulai: f.kontrakMulai, kontrakAkhir: f.kontrakAkhir } : {}),
  };
  try {
    if (editId.value) await api.put(`/honorarium/karyawan/${editId.value}`, body);
    else await api.post('/honorarium/karyawan', body);
    notice.value = `Data ${body.fullName} tersimpan.`;
    formOpen.value = false;
    await loadKaryawan();
  } catch (err) {
    formError.value = errMsg(err, 'Gagal menyimpan karyawan.');
  } finally {
    formBusy.value = false;
  }
}

async function loadKaryawan() {
  const res = await api.get<{ rows: Employee[]; canManage: boolean; lihatGaji: boolean; units: Unit[]; akun: Akun[] }>('/honorarium/karyawan');
  rows.value = res.data.rows;
  canManage.value = res.data.canManage;
  lihatGaji.value = Boolean(res.data.lihatGaji);
  units.value = res.data.units;
  akun.value = res.data.akun;
}

/** Akun login yang belum tertaut ke karyawan lain. */
const akunPilihan = computed(() => [
  { value: '', label: 'Tidak memakai sistem' },
  ...akun.value.filter((a) => !a.employeeId || a.employeeId === editId.value).map((a) => ({ value: a.id, label: a.fullName, sub: a.email })),
]);

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    await loadKaryawan();
  } catch (err) {
    errorMsg.value = errMsg(err, 'Gagal memuat data.');
  } finally {
    loading.value = false;
  }
}
onMounted(load);

// ---------------- Impor Excel ----------------
interface BarisImpor {
  baris: number;
  nip: string;
  fullName: string;
  unit: string | null;
  gaji: number | null;
  aksi: 'BARU' | 'UBAH' | 'SAMA' | 'SALAH';
  perubahan: string[];
  errors: string[];
}
interface Ringkasan { baru: number; ubah: number; sama: number; salah: number }
const imporOpen = ref(false);
const imporBusy = ref(false);
const imporFile = ref<{ name: string; base64: string } | null>(null);
const imporRows = ref<BarisImpor[]>([]);
const imporErrors = ref<string[]>([]);
const ringkasan = ref<Ringkasan | null>(null);
const AKSI: Record<BarisImpor['aksi'], { label: string; tone: string }> = {
  BARU: { label: 'Baru', tone: 'tone-info' },
  UBAH: { label: 'Diubah', tone: 'tone-warn' },
  SAMA: { label: 'Tidak berubah', tone: 'tone-neutral' },
  SALAH: { label: 'Perlu diperbaiki', tone: 'tone-bad' },
};
/** Baris yang perlu dilihat: salah dulu, lalu baru dan diubah. Baris yang sama tidak ditampilkan. */
const imporTampil = computed(() => {
  const order = { SALAH: 0, BARU: 1, UBAH: 2, SAMA: 3 };
  return imporRows.value.filter((r) => r.aksi !== 'SAMA').sort((a, b) => order[a.aksi] - order[b.aksi] || a.baris - b.baris);
});
const akanDisimpan = computed(() => (ringkasan.value ? ringkasan.value.baru + ringkasan.value.ubah : 0));
const bisaSimpan = computed(() => Boolean(imporFile.value && ringkasan.value && ringkasan.value.salah === 0 && akanDisimpan.value > 0 && !imporErrors.value.length));

function openImpor() {
  imporFile.value = null;
  imporRows.value = [];
  imporErrors.value = [];
  ringkasan.value = null;
  imporOpen.value = true;
}
async function unduhTemplate() {
  try {
    await downloadApiBlob('/honorarium/karyawan/template', 'Template Karyawan.xlsx');
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : 'Gagal mengunduh template.';
  }
}
function bacaBase64(f: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error(`${f.name} tidak bisa dibaca.`));
    reader.readAsDataURL(f);
  });
}
async function kirimImpor(simpan: boolean) {
  const res = await api.post<{ rows: BarisImpor[]; errors: string[]; ringkasan: Ringkasan; disimpan: boolean }>('/honorarium/karyawan/impor', {
    fileName: imporFile.value!.name,
    contentBase64: imporFile.value!.base64,
    simpan,
  });
  imporRows.value = res.data.rows;
  imporErrors.value = res.data.errors;
  ringkasan.value = res.data.ringkasan;
  return res.data;
}
async function pilihFileImpor(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  imporRows.value = [];
  imporErrors.value = [];
  ringkasan.value = null;
  imporFile.value = null;
  if (file.size > 1024 * 1024) {
    imporErrors.value = ['Ukuran file lebih dari 1 MB.'];
    return;
  }
  imporBusy.value = true;
  try {
    imporFile.value = { name: file.name, base64: await bacaBase64(file) };
    await kirimImpor(false);
  } catch (err) {
    imporErrors.value = [errMsg(err, 'Gagal membaca file.')];
  } finally {
    imporBusy.value = false;
  }
}
async function simpanImpor() {
  if (!bisaSimpan.value) return;
  imporBusy.value = true;
  try {
    const out = await kirimImpor(true);
    const r = out.ringkasan;
    notice.value = `Impor selesai: ${r.baru} karyawan baru ditambahkan, ${r.ubah} diperbarui, ${r.sama} tidak berubah.`;
    imporOpen.value = false;
    await loadKaryawan();
  } catch (err) {
    imporErrors.value = [errMsg(err, 'Gagal menyimpan impor.')];
  } finally {
    imporBusy.value = false;
  }
}
</script>

<template>
  <div class="pgd-page">
    <section class="overview-header">
      <div>
        <h1 class="page-title">Karyawan PMO</h1>
        <p class="page-subtitle">Data karyawan untuk honorarium KSU dan perjalanan dinas. Unit karyawan mengikuti tempat penugasan.</p>
      </div>
      <div class="header-actions">
        <button type="button" class="ghost-btn" :disabled="loading" @click="load"><i class="pi pi-refresh" :class="{ 'pi-spin': loading }"></i> Muat Ulang</button>
        <button v-if="canManage" type="button" class="ghost-btn" @click="openImpor"><i class="pi pi-file-excel"></i> Impor Excel</button>
        <button v-if="canManage" type="button" class="primary-btn" @click="openForm()"><i class="pi pi-plus"></i> Tambah Karyawan</button>
      </div>
    </section>

    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
    <StateBanner v-if="loading" state="loading" title="Memuat" message="Mengambil data..." />

    <!-- Karyawan -->
    <article v-else class="poital-card">
      <div class="card-header-bar">
        <div class="card-title-wrap">
          <h2 class="card-title">Daftar Karyawan</h2>
          <span class="count-chip">{{ aktif.length }} aktif dari {{ rows.length }}</span>
        </div>
        <div class="search-wrap">
          <i class="pi pi-search search-ico"></i>
          <input v-model="search" type="search" class="search-input" maxlength="100" placeholder="Cari nama, NIP, jabatan, atau unit" aria-label="Cari karyawan" />
        </div>
      </div>
      <p v-if="!canManage" class="hint-text"><i class="pi pi-lock"></i> Hanya Manajer Keuangan yang bisa menambah atau mengubah data karyawan.<template v-if="!lihatGaji"> Gaji hanya terlihat oleh bagian keuangan.</template></p>
      <StateBanner v-if="filtered.length === 0" state="empty" title="Belum Ada Karyawan" message="Tambahkan karyawan supaya file absen bisa dicocokkan." />
      <div v-else class="table-wrap">
        <table class="clean-products-table">
          <thead>
            <tr><th>Nama</th><th>Unit</th><th>Kelompok</th><th>Kontrak</th><th>Masuk</th><th v-if="lihatGaji" class="col-price">Gaji</th><th>BPJS</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            <tr v-for="e in filtered" :key="e.id" class="unit-row">
              <td>
                <strong>{{ e.fullName }}</strong>
                <div class="cell-sub">{{ e.nip }} · {{ e.position }}</div>
                <div v-if="e.absenName" class="cell-sub">Di absen: {{ e.absenName }}</div>
                <div v-if="e.user" class="cell-sub">Akun: {{ e.user.email }}</div>
              </td>
              <td>{{ e.businessUnit ? $unit(e.businessUnit) : '-' }}</td>
              <td>{{ kelompokLabel(e.honorGroup) }}</td>
              <td>{{ e.noKontrak || '-' }}<div v-if="e.kontrakAkhir" class="cell-sub">s.d. {{ formatDate(e.kontrakAkhir) }}</div></td>
              <td>{{ formatDate(e.joinDate) }}<div v-if="e.exitDate" class="cell-sub">Keluar {{ formatDate(e.exitDate) }}</div></td>
              <td v-if="lihatGaji" class="col-price"><strong>{{ formatRupiah(e.gaji ?? 0) }}</strong></td>
              <td>{{ e.ikutBpjs ? 'Ikut' : 'Tidak' }}</td>
              <td><span class="tag" :class="e.status === 'RESIGNED' ? 'tone-neutral' : 'tone-ok'">{{ STATUS.find((s) => s.value === e.status)?.label ?? e.status }}</span></td>
              <td><button v-if="canManage" type="button" class="ghost-btn small" @click="openForm(e)"><i class="pi pi-pencil"></i> Ubah</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <ModalDialog :open="formOpen" :title="editId ? 'Ubah Karyawan' : 'Tambah Karyawan'" maxWidth="760px" @close="formOpen = false">
      <div class="hnr-modal">
        <div class="form-grid">
          <div class="field span-2"><label class="form-label" for="k-nama">Nama lengkap <span class="req">*</span></label><input id="k-nama" :class="{ 'is-invalid': errOf('fullName') }" :aria-invalid="Boolean(errOf('fullName'))" @blur="touch('fullName')" v-model="form.fullName" class="form-input" maxlength="120" /><small v-if="errOf('fullName')" class="field-error">{{ errOf('fullName') }}</small></div>
          <div class="field"><label class="form-label" for="k-nip">NIP <span class="req">*</span></label><input id="k-nip" :class="{ 'is-invalid': errOf('nip') }" :aria-invalid="Boolean(errOf('nip'))" @blur="touch('nip')" v-model="form.nip" class="form-input" maxlength="40" /><small v-if="errOf('nip')" class="field-error">{{ errOf('nip') }}</small></div>
          <div class="field"><label class="form-label" for="k-nik">NIK (opsional)</label><input id="k-nik" :class="{ 'is-invalid': errOf('nik') }" :aria-invalid="Boolean(errOf('nik'))" @blur="touch('nik')" v-model="form.nik" class="form-input" maxlength="16" inputmode="numeric" /><small v-if="errOf('nik')" class="field-error">{{ errOf('nik') }}</small></div>
          <div class="field">
            <label class="form-label" for="k-unit">Unit</label>
            <select id="k-unit" v-model="form.businessUnitId" class="form-input">
              <option value="">Tanpa unit</option>
              <option v-for="u in units" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
            </select>
          </div>
          <div class="field"><label class="form-label" for="k-jab">Jabatan <span class="req">*</span></label><input id="k-jab" :class="{ 'is-invalid': errOf('position') }" :aria-invalid="Boolean(errOf('position'))" @blur="touch('position')" v-model="form.position" class="form-input" maxlength="120" /><small v-if="errOf('position')" class="field-error">{{ errOf('position') }}</small></div>
          <div class="field">
            <label class="form-label" for="k-akun">Akun login</label>
            <SearchSelect id="k-akun" v-model="form.userId" :options="akunPilihan" placeholder="Cari akun" />
          </div>
          <div class="field">
            <label class="form-label" for="k-kel">Kelompok pos DRAUK</label>
            <select id="k-kel" v-model="form.honorGroup" class="form-input"><option v-for="k in KELOMPOK" :key="k.value" :value="k.value">{{ k.label }}</option></select>
          </div>
          <div class="field"><label class="form-label" for="k-gaji">Gaji per bulan <span class="req">*</span></label><input id="k-gaji" :class="{ 'is-invalid': errOf('gaji') }" :aria-invalid="Boolean(errOf('gaji'))" @blur="touch('gaji')" v-model.number="form.gaji" type="number" min="0" step="1000" class="form-input" /><small v-if="errOf('gaji')" class="field-error">{{ errOf('gaji') }}</small></div>
          <div class="field"><label class="form-label" for="k-masuk">Tanggal masuk <span class="req">*</span></label><input id="k-masuk" :class="{ 'is-invalid': errOf('joinDate') }" :aria-invalid="Boolean(errOf('joinDate'))" @blur="touch('joinDate')" v-model="form.joinDate" type="date" class="form-input" /><small v-if="errOf('joinDate')" class="field-error">{{ errOf('joinDate') }}</small></div>
          <div class="field"><label class="form-label" for="k-keluar">Tanggal keluar (kalau ada)</label><input id="k-keluar" :class="{ 'is-invalid': errOf('exitDate') }" :aria-invalid="Boolean(errOf('exitDate'))" @blur="touch('exitDate')" v-model="form.exitDate" type="date" class="form-input" /><small v-if="errOf('exitDate')" class="field-error">{{ errOf('exitDate') }}</small></div>
          <div class="field">
            <label class="form-label" for="k-status">Status</label>
            <select id="k-status" v-model="form.status" class="form-input"><option v-for="s in STATUS" :key="s.value" :value="s.value">{{ s.label }}</option></select>
          </div>
          <div class="field">
            <span class="form-label">BPJS</span>
            <label class="check-line"><input v-model="form.ikutBpjs" type="checkbox" /> Ikut BPJS (iuran dipotong dari gaji)</label>
          </div>
          <div class="field"><label class="form-label" for="k-bank">Bank</label><input id="k-bank" v-model="form.bankName" class="form-input" maxlength="60" /></div>
          <div class="field"><label class="form-label" for="k-rek">Nomor rekening</label><input id="k-rek" v-model="form.bankAccountNo" class="form-input" maxlength="40" /></div>
          <div class="field span-2"><label class="form-label" for="k-kontrak">Nomor kontrak</label><input id="k-kontrak" :class="{ 'is-invalid': errOf('noKontrak') }" :aria-invalid="Boolean(errOf('noKontrak'))" @blur="touch('noKontrak')" v-model="form.noKontrak" class="form-input" maxlength="60" placeholder="Contoh: SK/PMO/PUT-PK/2026/014" /><small v-if="errOf('noKontrak')" class="field-error">{{ errOf('noKontrak') }}</small></div>
          <div class="field"><label class="form-label" for="k-kmulai">Mulai kontrak</label><input id="k-kmulai" :class="{ 'is-invalid': errOf('kontrakMulai') }" :aria-invalid="Boolean(errOf('kontrakMulai'))" @blur="touch('kontrakMulai')" v-model="form.kontrakMulai" type="date" class="form-input" /><small v-if="errOf('kontrakMulai')" class="field-error">{{ errOf('kontrakMulai') }}</small></div>
          <div class="field"><label class="form-label" for="k-kakhir">Akhir kontrak</label><input id="k-kakhir" :class="{ 'is-invalid': errOf('kontrakAkhir') }" :aria-invalid="Boolean(errOf('kontrakAkhir'))" @blur="touch('kontrakAkhir')" v-model="form.kontrakAkhir" type="date" class="form-input" /><small v-if="errOf('kontrakAkhir')" class="field-error">{{ errOf('kontrakAkhir') }}</small></div>
          <div class="field span-2"><label class="form-label" for="k-npwp">NPWP</label><input id="k-npwp" v-model="form.npwp" class="form-input" maxlength="30" /></div>
        </div>
        <div class="drawer-foot modal-foot">
          <AlertBanner v-if="formError" variant="danger" title="Gagal" :message="formError" @dismiss="formError = ''" />
          <div class="drawer-actions-bar">
            <span class="spacer"></span>
            <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="formBusy" @click="formOpen = false">Batal</button>
            <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="formBusy" @click="saveEmployee"><i class="pi pi-save"></i> Simpan</button>
          </div>
        </div>
      </div>
    </ModalDialog>

    <ModalDialog :open="imporOpen" title="Impor Karyawan dari Excel" maxWidth="900px" @close="imporBusy || (imporOpen = false)">
      <div class="hnr-modal">
        <ol class="impor-steps">
          <li>
            Unduh template. Isinya data karyawan yang terdaftar sekarang.
            <button type="button" class="ghost-btn small" @click="unduhTemplate"><i class="pi pi-download"></i> Unduh Template</button>
          </li>
          <li>Ubah baris yang perlu, atau tambah karyawan baru di baris paling bawah. Karyawan dikenali dari NIP, jadi jangan ubah NIP karyawan lama.</li>
          <li>Unggah filenya, periksa hasilnya, lalu simpan.</li>
        </ol>
        <div class="field">
          <label class="form-label" for="k-impor">File Excel (.xlsx)</label>
          <input id="k-impor" type="file" class="form-input" :disabled="imporBusy" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" @change="pilihFileImpor" />
          <small class="cell-sub">{{ imporBusy ? 'Memeriksa file...' : imporFile ? imporFile.name : 'Maksimal 1 MB dan 500 karyawan.' }}</small>
        </div>

        <AlertBanner v-for="(m, i) in imporErrors" :key="i" variant="danger" title="Tidak bisa diimpor" :message="m" />

        <template v-if="ringkasan">
          <div class="impor-chips">
            <span class="tag tone-info">{{ ringkasan.baru }} baru</span>
            <span class="tag tone-warn">{{ ringkasan.ubah }} diubah</span>
            <span class="tag tone-neutral">{{ ringkasan.sama }} tidak berubah</span>
            <span v-if="ringkasan.salah" class="tag tone-bad">{{ ringkasan.salah }} perlu diperbaiki</span>
          </div>
          <p v-if="ringkasan.salah" class="hint-text"><i class="pi pi-info-circle"></i> Perbaiki baris yang salah di file, lalu unggah ulang. Tidak ada data yang disimpan sebelum semua baris benar.</p>
          <p v-else-if="!akanDisimpan" class="hint-text"><i class="pi pi-info-circle"></i> Semua data di file sama dengan data sekarang. Tidak ada yang perlu disimpan.</p>
          <div v-if="imporTampil.length" class="table-wrap impor-table">
            <table class="clean-products-table">
              <thead>
                <tr><th>Baris</th><th>Karyawan</th><th>Unit</th><th class="col-price">Gaji</th><th>Hasil</th><th>Keterangan</th></tr>
              </thead>
              <tbody>
                <tr v-for="r in imporTampil" :key="r.baris">
                  <td>{{ r.baris }}</td>
                  <td><strong>{{ r.fullName || '-' }}</strong><div class="cell-sub">{{ r.nip || 'Tanpa NIP' }}</div></td>
                  <td>{{ r.unit ? $unit(r.unit) : '-' }}</td>
                  <td class="col-price">{{ r.gaji !== null ? formatRupiah(r.gaji) : '-' }}</td>
                  <td><span class="tag" :class="AKSI[r.aksi].tone">{{ AKSI[r.aksi].label }}</span></td>
                  <td>
                    <ul v-if="r.errors.length" class="impor-errors"><li v-for="(m, i) in r.errors" :key="i">{{ m }}</li></ul>
                    <span v-else-if="r.perubahan.length" class="cell-sub">{{ r.perubahan.join(', ') }}</span>
                    <span v-else class="cell-sub">Karyawan baru</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>

        <div class="drawer-foot modal-foot">
          <div class="drawer-actions-bar">
            <span class="spacer"></span>
            <button type="button" class="btn-drawer-action btn-drawer-ghost" :disabled="imporBusy" @click="imporOpen = false">Batal</button>
            <button type="button" class="btn-drawer-action btn-drawer-success" :disabled="imporBusy || !bisaSimpan" @click="simpanImpor">
              <i class="pi pi-save"></i> {{ akanDisimpan ? `Simpan ${akanDisimpan} Karyawan` : 'Simpan' }}
            </button>
          </div>
        </div>
      </div>
    </ModalDialog>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>

<style scoped>
/* Gaya dasar disalin dari PencatatanPage.vue supaya tampilan Belanja seragam. */
/* ---------- Gaya sama dengan halaman Pengadaan (PengadaanPage.vue), yang mengikuti Dashboard ---------- */
.pgd-page { width: 100%; max-width: 1440px; margin: 0 auto; padding-bottom: 24px; display: flex; flex-direction: column; gap: 18px; }
.overview-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.page-title { font-size: 20px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; color: #111827; margin: 0; }
.page-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; max-width: 820px; }
.ghost-btn { display: inline-flex; align-items: center; gap: 8px; height: 36px; padding: 0 14px; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; font-size: 13.5px; font-weight: 500; color: #111827; cursor: pointer; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); }
.ghost-btn:hover:not(:disabled) { background: #f9fafb; }

/* Kartu gradasi dari dropx-kit.css. Di sini hanya penyesuaian khusus halaman ini. */
.dropx-kpi-card { min-width: 0; }
.kpi-value { overflow-wrap: anywhere; }

/* Kartu putih + tabel polos */
.poital-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 20px; box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05); min-width: 0; display: flex; flex-direction: column; gap: 14px; }
.card-header-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-title-wrap { display: flex; align-items: center; gap: 10px; }
.card-title { margin: 0; font-size: 14.5px; font-weight: 600; letter-spacing: -0.015em; color: #111827; }
.count-chip { font-size: 12px; font-weight: 500; padding: 2px 8px; border-radius: 9999px; background: #f3f4f6; color: #6b7280; }
.search-wrap { position: relative; display: flex; align-items: center; flex: 0 1 300px; }
.search-ico { position: absolute; left: 11px; font-size: 13px; color: #9ca3af; pointer-events: none; }
.search-input { width: 100%; height: 36px; padding: 0 12px 0 32px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; font-size: 13.5px; color: #111827; outline: none; }
.search-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.15); }

.range-pills { display: inline-flex; flex-wrap: wrap; gap: 2px; align-self: flex-start; padding: 3px; border-radius: 8px; background: #f3f4f6; border: 1px solid #e5e7eb; }
.range-btn { display: inline-flex; align-items: center; gap: 6px; border: none; background: transparent; color: #6b7280; font-size: 12.5px; font-weight: 500; padding: 5px 10px; border-radius: 6px; cursor: pointer; transition: background 140ms ease, color 140ms ease; }
.range-btn:hover { color: #111827; }
.range-btn.active { background: #0b2144; color: #fff; }
.range-count { font-size: 11px; font-weight: 600; padding: 0 6px; border-radius: 9999px; background: rgba(0, 0, 0, 0.06); }
.range-btn.active .range-count { background: rgba(255, 255, 255, 0.2); }

.table-wrap { width: 100%; overflow-x: auto; }
/* FIN-51 umur utang */
.aging-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.aging-box { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: 10px; border: 1px solid #e5e7eb; background: #fff; min-width: 0; }
.aging-box strong { font-size: 15px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.aging-label { font-size: 12px; color: #6b7280; }
.aging-count { font-size: 11.5px; color: #6b7280; }
.aging-box.aging-ok { border-left: 3px solid #10b981; }
.aging-box.aging-warn { border-left: 3px solid #f59e0b; }
.aging-box.aging-bad { border-left: 3px solid #ef4444; }
.aging-box.empty { border-left-color: #e5e7eb; }
.aging-box.empty strong { color: #9ca3af; }
.due-soon { color: #b45309; font-weight: 500; }
.due-warn { color: #d97706; font-weight: 600; }
.due-bad { color: #dc2626; font-weight: 600; }
@media (max-width: 900px) { .aging-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.clean-products-table { width: 100%; border-collapse: collapse; }
.clean-products-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; background: transparent; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.clean-products-table td { padding: 12px 14px; font-size: 13.5px; color: #111827; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.clean-products-table td strong { font-weight: 500; }
.clean-products-table tbody tr:last-child td { border-bottom: none; }
.clean-products-table th.col-price, .col-price { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.doc-no { white-space: nowrap; font-variant-numeric: tabular-nums; color: #034693; font-weight: 500; }
.unit-row { cursor: pointer; transition: background 120ms ease; }
.unit-row:hover { background: #f9fafb; }
.unit-row.active { background: #eff6ff; }
.unit-row.active:hover { background: #e5effd; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.text-rose { color: #be123c; }
.text-emerald { color: #047857; }
.text-blue { color: #034693; }
.text-mine { color: #034693; font-weight: 600; }

/* Pill di header drawer */
.doc-code-pill { font-family: monospace; font-size: 0.82rem; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: #f1f5f9; color: #1e293b; border: 1px solid #e2e8f0; }
.unit-badge-pill { font-size: 0.68rem; font-weight: 700; padding: 1px 6px; border-radius: 5px; text-transform: uppercase; }
.unit-its { background: #eff6ff; color: #1d4ed8; }
.unit-mice { background: #fdf4ff; color: #a21caf; }
.unit-tci { background: #f0fdf4; color: #15803d; }
.unit-klinik { background: #fff1f2; color: #be123c; }
.unit-default { background: #f1f5f9; color: #64748b; }
.stage-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; border-radius: 999px; white-space: nowrap; }
.stage-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

@media (max-width: 1200px) {
  .kpi-metric-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 768px) {
  .kpi-metric-row { grid-template-columns: 1fr; gap: 12px; }
  .search-wrap { flex-basis: 100%; }
}

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.tag.small { height: 20px; font-size: 11px; margin-left: 6px; }
.tone-neutral { background: #f3f4f6; color: #374151; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-info { background: #eff6ff; color: #1d4ed8; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }

/* ---------- Drawer detail: gaya sama dengan drawer Anggaran (BudgetsView.vue) ---------- */
.drawer-header-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-right: 12px; }
.drawer-inner-content { display: flex; flex-direction: column; gap: 20px; padding: 4px 4px 12px; }
.drawer-hero-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 20px; padding: 18px 20px; display: flex; flex-direction: column; gap: 8px; }
.drawer-title { font-size: 1.35rem; font-weight: 800; color: #0f172a; margin: 0; line-height: 1.3; }
.drawer-meta-list { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; font-size: 0.82rem; color: #64748b; }
.drawer-meta-list strong { color: #334155; }
.meta-item { display: inline-flex; align-items: center; gap: 5px; }
.text-primary { color: #034693; }

.drawer-flow-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 20px; padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; }
.drawer-flow-card .section-title-wrap { font-size: 0.9rem; color: #0f172a; }
.stage-track { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); position: relative; }
.stage-track li { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 4px; position: relative; min-width: 0; padding: 0 2px; }
/* garis penghubung antar tahap */
.stage-track li:not(:first-child)::before { content: ''; position: absolute; top: 13px; right: 50%; width: 100%; height: 2px; background: #e2e8f0; z-index: 0; }
.stage-track li.st-done::before, .stage-track li.st-current::before { background: #10b981; }
.st-dot { position: relative; z-index: 1; width: 28px; height: 28px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: 700; background: #f1f5f9; color: #64748b; border: 2px solid #fff; box-shadow: 0 0 0 1px #e2e8f0; }
.st-dot .pi { font-size: 0.72rem; }
.st-label { font-size: 0.72rem; font-weight: 700; color: #0f172a; line-height: 1.25; margin-top: 2px; }
.st-actor { font-size: 0.68rem; color: #94a3b8; line-height: 1.2; }
.st-done .st-dot { background: #10b981; color: #fff; box-shadow: 0 0 0 1px #10b981; }
.st-current .st-dot { background: #034693; color: #fff; box-shadow: 0 0 0 4px rgba(3, 70, 147, 0.2); }
.st-current .st-label { color: #1d4ed8; }
.st-muted { opacity: 0.6; }

.drawer-kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
.dropx-kpi-card.mini { padding: 16px 18px; }
.dropx-kpi-card.mini .kpi-value { font-size: 1.2rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; overflow-wrap: normal; }
.dropx-kpi-card.mini .kpi-value-text { font-size: 1.05rem; }
.box-label { font-size: 12px; font-weight: 500; color: inherit; opacity: 0.85; }

.note-box { margin: 0; padding: 12px 14px; border-radius: 14px; font-size: 0.84rem; line-height: 1.5; }
.note-box ul { margin: 4px 0 0; padding-left: 18px; }
.note-box.info { background: #eff6ff; color: #1e3a8a; border: 1px solid #dbeafe; }
.note-box.bad { background: #fff1f2; color: #9f1239; border: 1px solid #ffe4e6; }

.drawer-section { display: flex; flex-direction: column; gap: 12px; }
.section-header-custom { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.section-title-wrap { display: flex; align-items: center; gap: 10px; }
.section-title-wrap h3 { font-size: 0.98rem; font-weight: 700; color: #0f172a; margin: 0; }
.section-hint { margin: 2px 0 0; font-size: 0.78rem; color: #64748b; }
.step-no { flex-shrink: 0; width: 26px; height: 26px; border-radius: 8px; background: #eff6ff; color: #034693; font-size: 0.8rem; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; }
.count-badge { flex-shrink: 0; padding: 3px 10px; border-radius: 999px; font-size: 0.74rem; font-weight: 700; }
.count-badge.ok { background: #ecfdf5; color: #047857; }
.count-badge.warn { background: #fffbeb; color: #b45309; }

/* Tabel di drawer: sama dengan tabel Rincian Pos Anggaran */
.drawer-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.drawer-table th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; background: transparent; padding: 10px 14px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.drawer-table td { padding: 12px 14px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.drawer-table tbody tr:last-child td { border-bottom: none; }
.drawer-table .money-col { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.drawer-table .strong { font-weight: 600; }
.drawer-table tr.picked td { background: #eff6ff; }
.cell-main { font-weight: 600; color: #0f172a; }
.cell-sub { font-size: 0.74rem; color: #64748b; margin-top: 2px; }


/* Baris penawaran vendor */
.quote-list { display: flex; flex-direction: column; gap: 6px; }
.quote-row { display: grid; grid-template-columns: 32px minmax(0, 1fr) 168px 112px 74px 30px; gap: 8px; align-items: center; padding: 6px 8px; border: 1px solid transparent; border-radius: 12px; }
.quote-row.picked { background: #f5f9ff; border-color: #bfdbfe; }
.quote-head { padding-top: 0; padding-bottom: 0; font-size: 12px; font-weight: 500; color: #6b7280; }
.pick { display: flex; justify-content: center; }
.pick input { width: 17px; height: 17px; accent-color: #034693; cursor: pointer; }
.pick input:disabled { cursor: not-allowed; }
.vendor-cell { display: flex; align-items: center; min-width: 0; }
.vendor-cell .form-input { flex: 1; }
.add-row { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; margin: 4px 0 0 8px; border: 1px dashed #bfdbfe; border-radius: 10px; background: #fff; color: #034693; font-size: 0.8rem; font-weight: 700; cursor: pointer; }
.add-row .pi { font-size: 0.72rem; }
.add-row:hover:not(:disabled) { background: #eff6ff; }
.add-row:disabled { color: #94a3b8; border-color: #e2e8f0; cursor: not-allowed; }
.icon-btn { width: 30px; height: 30px; border: none; background: none; color: #94a3b8; cursor: pointer; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; }
.icon-btn .pi { font-size: 0.75rem; }
.icon-btn:hover { background: #fff1f2; color: #e11d48; }

/* Input rupiah dibuat seukuran input lain */
.money-cell { display: flex; align-items: center; min-width: 0; }
.money-cell.end { justify-content: flex-end; margin-left: auto; max-width: 180px; }
.money-cell :deep(.currency-input-wrap) { min-height: 36px; border-radius: 10px; }
.money-cell :deep(.currency-prefix) { padding: 0 8px; font-size: 12px; font-weight: 600; }
.money-cell :deep(.currency-field) { min-height: 34px; padding: 4px 10px; font-size: 13px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }

.compare-bar { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; padding: 12px 16px; border-radius: 14px; border: 1px solid; }
.compare-bar > div { display: flex; flex-direction: column; gap: 3px; }
.compare-bar strong { font-size: 1rem; font-weight: 800; font-variant-numeric: tabular-nums; }
.compare-bar.ok { background: #ecfdf5; border-color: #d1fae5; color: #047857; }
.compare-bar.warn { background: #fffbeb; border-color: #fef3c7; color: #b45309; }
.total-line { display: flex; justify-content: flex-end; align-items: baseline; gap: 16px; padding: 4px 14px 0; font-size: 0.85rem; color: #64748b; }
.total-line strong { font-size: 1.05rem; font-weight: 800; color: #0f172a; }

.history-list { list-style: none; margin: 0; padding: 0 0 0 4px; display: flex; flex-direction: column; gap: 12px; }
.history-list li { display: flex; gap: 12px; align-items: flex-start; }
.history-dot { flex-shrink: 0; width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; background: #034693; box-shadow: 0 0 0 3px #eff6ff; }
.history-summary { font-size: 0.85rem; color: #0f172a; font-weight: 500; }
.hint-text { margin: 0; font-size: 0.84rem; color: #475569; }

/* Footer drawer: cek, catatan, tombol */
.drawer-foot { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.checks { font-size: 0.8rem; line-height: 1.5; color: #b45309; background: #fffbeb; border: 1px solid #fef3c7; border-radius: 12px; padding: 8px 12px; }
.checks ul { margin: 2px 0 0; padding-left: 18px; }
.drawer-actions-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.spacer { flex: 1; }
.btn-drawer-action { display: inline-flex; align-items: center; gap: 6px; padding: 9px 16px; border-radius: 10px; font-size: 0.82rem; font-weight: 700; border: 1px solid transparent; cursor: pointer; transition: all 140ms ease; white-space: nowrap; }
.btn-drawer-action .pi { font-size: 0.78rem; }
.btn-drawer-primary { background: #034693; color: #fff; }
.btn-drawer-primary:hover:not(:disabled) { background: #023470; }
.btn-drawer-success { background: #10b981; color: #fff; }
.btn-drawer-success:hover:not(:disabled) { background: #059669; }
.btn-drawer-ghost { background: #f8fafc; color: #1e293b; border-color: #e2e8f0; }
.btn-drawer-ghost:hover:not(:disabled) { background: #fff; border-color: #cbd5e1; }
.btn-drawer-danger { background: #fff; color: #e11d48; border-color: #fecdd3; }
.btn-drawer-danger:hover:not(:disabled) { background: #fff1f2; }
.btn-drawer-action:disabled { opacity: 0.5; cursor: not-allowed; }

.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-label { font-size: 0.8rem; font-weight: 600; color: #334155; }
.form-input { height: 36px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 0.82rem; color: #0f172a; background: #fff; outline: none; width: 100%; min-width: 0; transition: all 140ms ease; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.pg-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }

@media (max-width: 720px) {
  .drawer-kpi-grid { grid-template-columns: 1fr; }
  .stage-track { grid-template-columns: repeat(4, minmax(0, 1fr)); row-gap: 12px; }
  .stage-track li::before { display: none; }
  .quote-row { grid-template-columns: 32px 1fr 1fr; }
  .quote-head { display: none; }
  .compare-bar { grid-template-columns: 1fr; }
}

/* Khusus pencatatan pembayaran */
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
.span-2 { grid-column: span 2; }
.field-hint { font-size: 12px; color: #6b7280; }
.locked-amount { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 12px; border-radius: 10px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 0.9rem; font-weight: 700; color: #0f172a; font-variant-numeric: tabular-nums; }
.locked-amount .pi { font-size: 0.75rem; color: #94a3b8; }
.info-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; margin: 0; padding: 14px 16px; border: 1px solid #e5e7eb; border-radius: 12px; }
.info-grid dt { font-size: 12px; color: #6b7280; }
.info-grid dd { margin: 2px 0 0; font-size: 13.5px; font-weight: 600; color: #111827; }
.hint-text .pi { font-size: 0.8rem; margin-right: 4px; color: #94a3b8; }
@media (max-width: 720px) {
  .form-grid, .info-grid { grid-template-columns: 1fr; }
  .span-2 { grid-column: auto; }
}

/* Honorarium */
.header-actions { display: flex; gap: 10px; align-items: center; }
.primary-btn { display: inline-flex; align-items: center; gap: 8px; padding: 9px 16px; border-radius: 10px; border: none; background: #1e3a8a; color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
.primary-btn:hover { background: #1e40af; }
.ghost-btn.small { padding: 5px 10px; font-size: 12px; }
.drawer-kpi-grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.drawer-actions-bar.inline { margin-top: 12px; }
.combo-card { border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; background: #f8fafc; }
.combo-head { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.pph-input { width: 120px; text-align: right; padding: 4px 8px; }
.file-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.file-list li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 12px; border: 1px solid #e2e8f0; border-radius: 10px; }
.absen-view { margin-top: 12px; border: 1px solid #e2e8f0; border-radius: 12px; padding: 10px; }
.absen-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.absen-search { max-width: 220px; }
.absen-scroll { max-height: 360px; overflow: auto; }
.row-off td { color: #94a3b8; }
@media (max-width: 720px) {
  .drawer-kpi-grid.four { grid-template-columns: 1fr 1fr; }
}
.hnr-modal { display: flex; flex-direction: column; gap: 14px; }
.impor-steps { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 8px; font-size: 13.5px; color: #374151; }
.impor-steps li .ghost-btn { margin-left: 8px; vertical-align: middle; }
.impor-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.impor-table { max-height: 360px; overflow: auto; }
.impor-errors { margin: 0; padding-left: 16px; font-size: 12px; color: #991b1b; }
/* Isi popup punya padding bawah 24px: footer ditarik ke tepi bawah supaya isian tidak kelihatan di bawahnya. */
.modal-foot { position: sticky; bottom: -24px; z-index: 2; margin-bottom: -24px; padding-bottom: 24px; background: #fff; border-top: 1px solid #e2e8f0; padding-top: 12px; display: flex; flex-direction: column; gap: 10px; }
.req { color: #dc2626; font-weight: 700; }
.field-error { font-size: 0.74rem; line-height: 1.35; color: #dc2626; }
.form-input.is-invalid { border-color: #ef4444; }
.form-input.is-invalid:focus { border-color: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15); }
.check-line { display: flex; align-items: center; gap: 8px; font-size: 13px; padding-top: 8px; }
</style>

<style>
/* Footer drawer Honorarium (drawer di-teleport ke body, jadi tidak bisa pakai scoped) */
.hnr-drawer .p-drawer-footer { padding: 14px 24px 18px; border-top: 1px solid #e2e8f0; background: #fff; box-shadow: 0 -8px 20px -16px rgba(15, 23, 42, 0.3); }
</style>
