<script setup lang="ts">
/**
 * Master Data Pengeluaran.
 * Data acuan yang dipakai alur Pengeluaran (docs/iterasi-1/pengeluaran.md):
 *  - Unit Bisnis: tujuan alokasi anggaran (FIN-24).
 *  - Vendor: dipilih Purchasing saat pengadaan (FIN-26).
 *  - Akun Beban: dipakai Bendahara saat mencatat pengeluaran (FIN-28).
 *  - Rekening Bank: rekening pengeluaran penerima block grant (FIN-22).
 * Purchasing bisa menambah dan mengubah vendor. Akuntansi dan Manager Keuangan bisa menambah akun.
 * Tiap bagian dijaga izinnya sendiri, dan server tetap memeriksa izin yang sama.
 */
import { ref, computed, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { api, ApiClientError } from '../services/api';
import { formatRupiah } from '../utils/format';
import AlertBanner from '../components/AlertBanner.vue';
import ModalDialog from '../components/ModalDialog.vue';

type Section = 'unit' | 'vendor' | 'coa' | 'bank';

const SECTIONS: Record<Section, { title: string; description: string; permission: string }> = {
  unit: {
    title: 'Unit Bisnis',
    description: 'Unit yang menerima alokasi anggaran dari block grant dan mengajukan kebutuhan cost.',
    permission: 'allocation:view',
  },
  vendor: {
    title: 'Vendor',
    description: 'Rekanan yang dipilih Purchasing saat memproses pengadaan.',
    permission: 'procurement:view',
  },
  coa: {
    title: 'Akun Beban',
    description: 'Akun COA yang dipakai Bendahara saat mencatat pengeluaran.',
    permission: 'accounting:view',
  },
  bank: {
    title: 'Rekening Bank',
    description: 'Rekening pengeluaran tempat block grant diterima dan tagihan dibayar.',
    permission: 'reconciliation:view',
  },
};

const UNIT_TYPE: Record<string, string> = {
  REVENUE_CENTER: 'Pusat pendapatan',
  COST_CENTER: 'Pusat biaya',
  OPERATIONAL: 'Operasional',
};
const VENDOR_STATUS: Record<string, { label: string; tone: string }> = {
  ACTIVE: { label: 'Aktif', tone: 'ok' },
  DRAFT: { label: 'Draft', tone: 'muted' },
  UNDER_REVIEW: { label: 'Ditinjau', tone: 'info' },
  INACTIVE: { label: 'Nonaktif', tone: 'muted' },
  BLOCKED: { label: 'Diblokir', tone: 'danger' },
};
// Kategori lama dari data seed yang masih berupa kode.
const VENDOR_CATEGORY: Record<string, string> = {
  OPERATIONAL_SUPPLIER: 'Pemasok operasional',
};
const COA_TYPE: Record<string, string> = {
  ASSET: 'Aset',
  LIABILITY: 'Kewajiban',
  EQUITY: 'Ekuitas',
  REVENUE: 'Pendapatan',
  EXPENSE: 'Beban',
};

const route = useRoute();
const auth = useAuthStore();

const section = computed<Section>(() => {
  // Unit Bisnis dan Rekening Bank sekarang di master bersama (/master/unit-bisnis, /master/rekening-bank).
  const s = String(route.params.section || 'vendor');
  return (['vendor', 'coa'] as const).includes(s as 'vendor' | 'coa') ? (s as Section) : 'vendor';
});
const meta = computed(() => SECTIONS[section.value]);
const allowed = computed(() => auth.hasPermission(meta.value.permission));

const loading = ref(false);
const errorMsg = ref('');
const search = ref('');
const coaScope = ref<'EXPENSE' | 'ALL'>('EXPENSE');

const units = ref<any[]>([]);
const vendors = ref<any[]>([]);
const accounts = ref<any[]>([]);
const banks = ref<any[]>([]);

async function load() {
  errorMsg.value = '';
  search.value = '';
  if (!allowed.value) return;
  loading.value = true;
  try {
    if (section.value === 'unit') {
      const res = await api.get<{ businessUnits: any[] }>('/master/overview');
      units.value = res.data.businessUnits ?? [];
    } else if (section.value === 'vendor') {
      const res = await api.get<any[]>('/procurement/vendors');
      vendors.value = res.data ?? [];
    } else if (section.value === 'coa') {
      const res = await api.get<{ accounts: any[] }>('/accounting/coa');
      accounts.value = res.data.accounts ?? [];
    } else {
      const res = await api.get<any[]>('/reconciliation/bank-accounts');
      banks.value = (res.data ?? []).filter((b) => b.domain === 'PENGELUARAN');
    }
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat data. Coba lagi beberapa saat.';
  } finally {
    loading.value = false;
  }
}

watch(section, load, { immediate: true });

const q = computed(() => search.value.trim().toLowerCase());
function hit(...values: unknown[]): boolean {
  return !q.value || values.some((v) => String(v ?? '').toLowerCase().includes(q.value));
}

const filteredUnits = computed(() => units.value.filter((u) => hit(u.code, u.name, u.managerName)));
const filteredVendors = computed(() =>
  vendors.value.filter((v) => hit(v.code, v.name, v.legalName, v.category, v.taxIdNpwp, v.contactName))
);
const expenseCount = computed(() => accounts.value.filter((a) => a.type === 'EXPENSE').length);
const filteredAccounts = computed(() =>
  accounts.value.filter((a) => (coaScope.value === 'ALL' || a.type === 'EXPENSE') && hit(a.code, a.name, a.parentCode))
);
const filteredBanks = computed(() => banks.value.filter((b) => hit(b.code, b.bankName, b.accountHolder, b.glAccountCode)));

const totalCount = computed(() => {
  if (section.value === 'unit') return units.value.length;
  if (section.value === 'vendor') return vendors.value.length;
  if (section.value === 'coa') return coaScope.value === 'ALL' ? accounts.value.length : expenseCount.value;
  return banks.value.length;
});

// Nomor rekening vendor hanya ditampilkan 4 digit terakhir.
function maskAccount(no: string | null | undefined): string {
  const digits = String(no ?? '').replace(/\s/g, '');
  if (digits.length <= 4) return digits || '-';
  return `•••• ${digits.slice(-4)}`;
}

// ---------------- Ubah vendor (FIN-26, Purchasing) ----------------
const canEditVendor = computed(() => auth.hasPermission('procurement:create'));
const VENDOR_FIELDS = [
  'name',
  'legalName',
  'taxIdNpwp',
  'category',
  'contactName',
  'email',
  'phone',
  'address',
  'bankName',
  'bankAccountNo',
  'bankAccountHolder',
  'hasConflictOfInterest',
  'conflictNote',
  'isPkp',
  'status',
] as const;
type VendorForm = Record<(typeof VENDOR_FIELDS)[number], any>;
const vendorEditing = ref<any | null>(null);
const vendorForm = ref<VendorForm>({} as VendorForm);
const vendorError = ref('');
const vendorNotice = ref('');
const vendorBusy = ref(false);

const vendorCreating = ref(false);
const EMPTY_VENDOR = { status: 'ACTIVE', isPkp: true, hasConflictOfInterest: false, conflictNote: '' };

function openVendorCreate() {
  vendorError.value = '';
  vendorCreating.value = true;
  vendorEditing.value = { code: 'baru' };
  vendorForm.value = Object.fromEntries(VENDOR_FIELDS.map((k) => [k, (EMPTY_VENDOR as Record<string, unknown>)[k] ?? ''])) as VendorForm;
}

function closeVendor() {
  vendorEditing.value = null;
  vendorCreating.value = false;
}

function openVendorEdit(v: any) {
  vendorError.value = '';
  vendorCreating.value = false;
  vendorEditing.value = v;
  vendorForm.value = Object.fromEntries(VENDOR_FIELDS.map((k) => [k, v[k] ?? (k === 'hasConflictOfInterest' ? false : k === 'isPkp' ? true : '')])) as VendorForm;
}

async function saveVendor() {
  const v = vendorEditing.value;
  if (!v) return;
  vendorError.value = '';
  if (vendorCreating.value) {
    const body: Record<string, unknown> = {};
    for (const k of VENDOR_FIELDS) {
      const val = vendorForm.value[k];
      body[k] = typeof val === 'string' ? val.trim() : val;
    }
    if (!body.hasConflictOfInterest || body.conflictNote === '') delete body.conflictNote;
    vendorBusy.value = true;
    try {
      const res = await api.post<{ code: string; name: string }>('/procurement/vendors', body);
      vendorNotice.value = `Vendor ${res.data.name} (${res.data.code}) sudah ditambahkan.`;
      closeVendor();
      await load();
    } catch (err) {
      vendorError.value = err instanceof ApiClientError ? err.message : 'Gagal menambah vendor.';
    } finally {
      vendorBusy.value = false;
    }
    return;
  }
  // Kirim hanya field yang berubah.
  const changes: Record<string, unknown> = {};
  for (const k of VENDOR_FIELDS) {
    let val = vendorForm.value[k];
    if (typeof val === 'string') val = val.trim();
    if (k === 'conflictNote' && val === '') val = null;
    if (val !== (v[k] ?? (k === 'conflictNote' ? null : k === 'isPkp' ? true : ''))) changes[k] = val;
  }
  if (Object.keys(changes).length === 0) {
    closeVendor();
    return;
  }
  vendorBusy.value = true;
  try {
    await api.patch(`/procurement/vendors/${v.id}`, changes);
    vendorNotice.value = `Data vendor ${v.name} sudah diubah.`;
    closeVendor();
    await load();
  } catch (err) {
    vendorError.value = err instanceof ApiClientError ? err.message : 'Gagal mengubah vendor.';
  } finally {
    vendorBusy.value = false;
  }
}

// ---------------- Tambah akun COA (Akuntansi, Manager Keuangan) ----------------
const canAddCoa = computed(() => auth.hasPermission('accounting:manage'));
const coaOpen = ref(false);
const coaBusy = ref(false);
const coaError = ref('');
const coaForm = ref({ code: '', name: '', type: 'EXPENSE', normalBalance: 'DEBIT', parentCode: '' });
// Saldo normal mengikuti jenis akun: Aset dan Beban di Debit, sisanya di Kredit. Tetap bisa diganti.
const NORMAL_OF: Record<string, string> = { ASSET: 'DEBIT', EXPENSE: 'DEBIT', LIABILITY: 'CREDIT', EQUITY: 'CREDIT', REVENUE: 'CREDIT' };
watch(() => coaForm.value.type, (t) => (coaForm.value.normalBalance = NORMAL_OF[t] ?? 'DEBIT'));
const parentOptions = computed(() => accounts.value.filter((a) => a.type === coaForm.value.type));

function openCoaCreate() {
  coaError.value = '';
  coaForm.value = { code: '', name: '', type: coaScope.value === 'ALL' ? 'ASSET' : 'EXPENSE', normalBalance: 'DEBIT', parentCode: '' };
  coaForm.value.normalBalance = NORMAL_OF[coaForm.value.type];
  coaOpen.value = true;
}

async function saveCoa() {
  coaError.value = '';
  const f = coaForm.value;
  const code = f.code.replace(/\s/g, '');
  if (!/^\d{4,20}$/.test(code)) {
    coaError.value = 'Kode akun berupa angka 4 sampai 20 digit, contoh 520201010100.';
    return;
  }
  coaBusy.value = true;
  try {
    const res = await api.post<{ code: string; name: string }>('/accounting/coa', {
      code,
      name: f.name.trim(),
      type: f.type,
      normalBalance: f.normalBalance,
      parentCode: f.parentCode || null,
    });
    vendorNotice.value = `Akun ${res.data.code} ${res.data.name} sudah ditambahkan.`;
    coaOpen.value = false;
    await load();
  } catch (err) {
    coaError.value = err instanceof ApiClientError ? err.message : 'Gagal menambah akun.';
  } finally {
    coaBusy.value = false;
  }
}

const SEARCH_PLACEHOLDER: Record<Section, string> = {
  unit: 'Cari kode, nama unit, atau manager',
  vendor: 'Cari nama vendor, kategori, atau NPWP',
  coa: 'Cari kode atau nama akun',
  bank: 'Cari bank, atas nama, atau akun GL',
};
</script>

<template>
  <div class="master-page">
    <div class="top-bar">
      <div>
        <h1 class="page-title">{{ meta.title }}</h1>
        <p class="page-subtitle">{{ meta.description }}</p>
      </div>
      <div class="top-actions">
        <button v-if="allowed" type="button" class="pill-btn-soft" :disabled="loading" @click="load">
          {{ loading ? 'Memuat...' : 'Muat Ulang' }}
        </button>
        <button v-if="allowed && section === 'vendor' && canEditVendor" type="button" class="pill-btn-navy" @click="openVendorCreate">Tambah Vendor</button>
        <button v-if="allowed && section === 'coa' && canAddCoa" type="button" class="pill-btn-navy" @click="openCoaCreate">Tambah Akun</button>
      </div>
    </div>

    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
    <AlertBanner v-if="vendorNotice" variant="success" title="Berhasil" :message="vendorNotice" @dismiss="vendorNotice = ''" />

    <section v-if="!allowed" class="card empty-card">
      Anda tidak punya akses ke data {{ meta.title.toLowerCase() }}. Hubungi admin bila akses ini dibutuhkan.
    </section>

    <section v-else class="card table-card">
      <div class="card-head">
        <div class="head-left">
          <span class="count-pill">{{ totalCount }} data</span>
          <div v-if="section === 'coa'" class="filter-pills" role="group" aria-label="Jenis akun">
            <button type="button" class="filter-pill" :class="{ active: coaScope === 'EXPENSE' }" @click="coaScope = 'EXPENSE'">
              Akun beban
            </button>
            <button type="button" class="filter-pill" :class="{ active: coaScope === 'ALL' }" @click="coaScope = 'ALL'">
              Semua akun
            </button>
          </div>
        </div>
        <input
          v-model="search"
          type="search"
          class="pill-search-input"
          maxlength="100"
          :placeholder="SEARCH_PLACEHOLDER[section]"
          :aria-label="SEARCH_PLACEHOLDER[section]"
        />
      </div>

      <div class="table-wrap">
        <!-- Unit Bisnis -->
        <table v-if="section === 'unit'" class="clean-table">
          <thead>
            <tr>
              <th>Kode</th>
              <th>Nama Unit</th>
              <th>Jenis</th>
              <th>Manager Unit</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!loading && filteredUnits.length === 0">
              <td colspan="5" class="empty-cell">Tidak ada unit yang cocok.</td>
            </tr>
            <tr v-for="u in filteredUnits" :key="u.id">
              <td><span class="mono-code">{{ u.code }}</span></td>
              <td class="row-main-text">{{ u.name }}</td>
              <td>{{ UNIT_TYPE[u.type] ?? u.type }}</td>
              <td>{{ u.managerName || '-' }}</td>
              <td>
                <span class="tag-pill" :class="u.isActive ? 'ok' : 'muted'">{{ u.isActive ? 'Aktif' : 'Nonaktif' }}</span>
              </td>
            </tr>
          </tbody>
        </table>

        <!-- Vendor -->
        <table v-else-if="section === 'vendor'" class="clean-table">
          <thead>
            <tr>
              <th>Vendor</th>
              <th>Kategori</th>
              <th>NPWP</th>
              <th>Kontak</th>
              <th>Rekening</th>
              <th>Status</th>
              <th v-if="canEditVendor"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!loading && filteredVendors.length === 0">
              <td :colspan="canEditVendor ? 7 : 6" class="empty-cell">Tidak ada vendor yang cocok.</td>
            </tr>
            <tr v-for="v in filteredVendors" :key="v.id">
              <td>
                <div class="row-main-text">{{ v.name }}</div>
                <div class="cell-sub">
                  <span class="mono-code">{{ v.code }}</span>
                  <template v-if="v.legalName && v.legalName !== v.name"> &middot; {{ v.legalName }}</template>
                </div>
              </td>
              <td>{{ VENDOR_CATEGORY[v.category] ?? v.category }}</td>
              <td class="nowrap">{{ v.taxIdNpwp }}</td>
              <td>
                <div>{{ v.contactName }}</div>
                <div class="cell-sub">{{ v.phone }}</div>
              </td>
              <td>
                <div>{{ v.bankName }} {{ maskAccount(v.bankAccountNo) }}</div>
                <div class="cell-sub">a.n. {{ v.bankAccountHolder }}</div>
              </td>
              <td>
                <span class="tag-pill" :class="(VENDOR_STATUS[v.status] ?? { tone: 'muted' }).tone">
                  {{ (VENDOR_STATUS[v.status] ?? { label: v.status }).label }}
                </span>
                <span v-if="v.hasConflictOfInterest" class="tag-pill danger">Konflik kepentingan</span>
                <span v-if="v.isPkp === false" class="tag-pill muted">Bukan PKP</span>
              </td>
              <td v-if="canEditVendor" class="nowrap">
                <button type="button" class="pill-btn-soft small" @click="openVendorEdit(v)">Ubah</button>
              </td>
            </tr>
          </tbody>
        </table>

        <!-- Akun beban -->
        <table v-else-if="section === 'coa'" class="clean-table">
          <thead>
            <tr>
              <th>Kode</th>
              <th>Nama Akun</th>
              <th>Jenis</th>
              <th>Saldo Normal</th>
              <th>Akun Induk</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!loading && filteredAccounts.length === 0">
              <td colspan="5" class="empty-cell">Tidak ada akun yang cocok.</td>
            </tr>
            <tr v-for="a in filteredAccounts" :key="a.id">
              <td><span class="mono-code">{{ a.code }}</span></td>
              <td>
                <span class="row-main-text">{{ a.name }}</span>
                <span v-if="a.isControlAccount" class="tag-pill muted inline-tag">Akun induk</span>
              </td>
              <td>{{ COA_TYPE[a.type] ?? a.type }}</td>
              <td>{{ a.normalBalance === 'DEBIT' ? 'Debit' : 'Kredit' }}</td>
              <td>{{ a.parentCode || '-' }}</td>
            </tr>
          </tbody>
        </table>

        <!-- Rekening bank -->
        <table v-else class="clean-table">
          <thead>
            <tr>
              <th>Rekening</th>
              <th>Atas Nama</th>
              <th>Unit</th>
              <th>Akun GL</th>
              <th class="col-num">Saldo</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!loading && filteredBanks.length === 0">
              <td colspan="6" class="empty-cell">Tidak ada rekening pengeluaran yang cocok.</td>
            </tr>
            <tr v-for="b in filteredBanks" :key="b.id">
              <td>
                <div class="row-main-text">{{ b.bankName }}</div>
                <div class="cell-sub"><span class="mono-code">{{ b.code }}</span> &middot; {{ b.accountNumberMasked }}</div>
              </td>
              <td>{{ b.accountHolder }}</td>
              <td>{{ b.businessUnit?.name ?? '-' }}</td>
              <td>{{ b.glAccountCode }}</td>
              <td class="col-num"><strong>{{ formatRupiah(b.currentBalance) }}</strong></td>
              <td>
                <span class="tag-pill" :class="b.isActive ? 'ok' : 'muted'">{{ b.isActive ? 'Aktif' : 'Nonaktif' }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <ModalDialog
      :open="Boolean(vendorEditing)"
      :title="vendorCreating ? 'Tambah Vendor' : vendorEditing ? `Ubah Vendor ${vendorEditing.code}` : ''"
      maxWidth="760px"
      @close="closeVendor"
    >
      <form class="vendor-form" @submit.prevent="saveVendor">
        <AlertBanner v-if="vendorError" variant="danger" title="Belum bisa disimpan" :message="vendorError" @dismiss="vendorError = ''" />
        <div class="form-grid">
          <label class="field">Nama vendor<input v-model="vendorForm.name" class="form-input" maxlength="200" required /></label>
          <label class="field">Nama badan hukum<input v-model="vendorForm.legalName" class="form-input" maxlength="200" required /></label>
          <label class="field">NPWP<input v-model="vendorForm.taxIdNpwp" class="form-input" maxlength="30" required /></label>
          <label class="field">Kategori<input v-model="vendorForm.category" class="form-input" maxlength="120" required /></label>
          <label class="field">Nama kontak<input v-model="vendorForm.contactName" class="form-input" maxlength="120" required /></label>
          <label class="field">Email<input v-model="vendorForm.email" class="form-input" type="email" maxlength="200" required /></label>
          <label class="field">Telepon<input v-model="vendorForm.phone" class="form-input" maxlength="30" required /></label>
          <label class="field">
            Status
            <select v-model="vendorForm.status" class="form-input">
              <option v-for="(s, code) in VENDOR_STATUS" :key="code" :value="code">{{ s.label }}</option>
            </select>
          </label>
          <label class="field span-2">Alamat<input v-model="vendorForm.address" class="form-input" maxlength="500" required /></label>
          <label class="field">Bank<input v-model="vendorForm.bankName" class="form-input" maxlength="120" required /></label>
          <label class="field">Nomor rekening<input v-model="vendorForm.bankAccountNo" class="form-input" maxlength="40" required /></label>
          <label class="field span-2">Atas nama rekening<input v-model="vendorForm.bankAccountHolder" class="form-input" maxlength="200" required /></label>
          <label class="check span-2"><input v-model="vendorForm.isPkp" type="checkbox" /> Vendor Pengusaha Kena Pajak (PKP): harga penawarannya sudah termasuk PPN 11%</label>
          <label class="check span-2"><input v-model="vendorForm.hasConflictOfInterest" type="checkbox" /> Vendor punya konflik kepentingan (tidak bisa dipilih di pengadaan)</label>
          <label v-if="vendorForm.hasConflictOfInterest" class="field span-2">
            Keterangan konflik<input v-model="vendorForm.conflictNote" class="form-input" maxlength="500" />
          </label>
        </div>
        <div class="form-actions">
          <button type="button" class="pill-btn-soft" :disabled="vendorBusy" @click="closeVendor">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="vendorBusy">{{ vendorBusy ? 'Menyimpan...' : 'Simpan' }}</button>
        </div>
      </form>
    </ModalDialog>

    <ModalDialog :open="coaOpen" title="Tambah Akun" maxWidth="640px" @close="coaOpen = false">
      <form class="vendor-form" @submit.prevent="saveCoa">
        <AlertBanner v-if="coaError" variant="danger" title="Belum bisa disimpan" :message="coaError" @dismiss="coaError = ''" />
        <div class="form-grid">
          <label class="field">Kode akun<input v-model="coaForm.code" class="form-input" inputmode="numeric" maxlength="24" placeholder="520201010100" required /></label>
          <label class="field">
            Jenis
            <select v-model="coaForm.type" class="form-input">
              <option v-for="(label, code) in COA_TYPE" :key="code" :value="code">{{ label }}</option>
            </select>
          </label>
          <label class="field span-2">Nama akun<input v-model="coaForm.name" class="form-input" maxlength="200" placeholder="Beban Jasa Profesi" required /></label>
          <label class="field">
            Saldo normal
            <select v-model="coaForm.normalBalance" class="form-input">
              <option value="DEBIT">Debit</option>
              <option value="CREDIT">Kredit</option>
            </select>
          </label>
          <label class="field">
            Akun induk (opsional)
            <select v-model="coaForm.parentCode" class="form-input">
              <option value="">Tanpa akun induk</option>
              <option v-for="a in parentOptions" :key="a.id" :value="a.code">{{ a.code }} {{ a.name }}</option>
            </select>
          </label>
        </div>
        <div class="form-actions">
          <button type="button" class="pill-btn-soft" :disabled="coaBusy" @click="coaOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="coaBusy">{{ coaBusy ? 'Menyimpan...' : 'Simpan' }}</button>
        </div>
      </form>
    </ModalDialog>
  </div>
</template>

<style scoped>
/* Gaya DropX Admin (DESIGN.md), sama dengan Rekonsiliasi Bank. */
.master-page {
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 28px;
}
.top-bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.top-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.page-title { margin: 0; font-size: 20px; font-weight: 600; color: #111827; }
.page-subtitle { margin: 4px 0 0; font-size: 13.5px; color: #6b7280; }
.card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.05), 0 1px 2px -1px rgba(0, 0, 0, 0.05);
}
.empty-card { padding: 24px; font-size: 13.5px; color: #4b5563; }
.table-card { overflow: hidden; }
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 16px 20px;
}
.head-left { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.count-pill {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border-radius: 9999px;
  background: #f3f4f6;
  color: #374151;
  font-size: 12.5px;
  font-weight: 500;
}
.pill-btn-soft {
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  background: #ffffff;
  color: #111827;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }
.filter-pills { display: flex; gap: 6px; }
.filter-pill {
  height: 30px;
  padding: 0 12px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: #6b7280;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.filter-pill:hover:not(.active) { background: #f3f4f6; color: #111827; }
.filter-pill.active { background: #034693; color: #ffffff; }
.pill-search-input {
  height: 36px;
  min-width: 280px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid #e5e7eb;
  font-size: 13.5px;
  outline: none;
}
.pill-search-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.table-wrap { width: 100%; overflow-x: auto; }
.clean-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.clean-table th {
  text-align: left;
  padding: 11px 20px;
  color: #6b7280;
  background: #fafafa;
  font-size: 12px;
  font-weight: 500;
  border-top: 1px solid #e5e7eb;
  border-bottom: 1px solid #e5e7eb;
  white-space: nowrap;
}
.clean-table td { padding: 12px 20px; border-bottom: 1px solid #f3f4f6; vertical-align: middle; color: #111827; }
.clean-table tbody tr:last-child td { border-bottom: none; }
.clean-table tbody tr:hover td { background: rgba(249, 250, 251, 0.85); }
.col-num { text-align: right !important; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.empty-cell { text-align: center; padding: 32px !important; color: #6b7280; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 500; color: #034693; }
.row-main-text { font-weight: 500; color: #111827; }
.cell-sub { font-size: 12px; color: #6b7280; margin-top: 2px; }
.tag-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 2px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.tag-pill.ok { background: rgba(16, 185, 129, 0.12); color: #059669; }
.tag-pill.info { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.tag-pill.muted { background: #f3f4f6; color: #4b5563; }
.tag-pill.danger { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.inline-tag { margin-left: 8px; }
@media (max-width: 680px) {
  .pill-search-input { min-width: 0; width: 100%; }
}

/* Ubah vendor (FIN-26). */
.pill-btn-soft.small { height: 30px; padding: 0 12px; font-size: 12.5px; }
.pill-btn-navy { height: 36px; padding: 0 16px; border-radius: 8px; border: 1px solid #034693; background: #034693; color: #fff; font-size: 13.5px; font-weight: 500; cursor: pointer; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-navy:disabled { opacity: 0.55; cursor: not-allowed; }
.vendor-form { display: flex; flex-direction: column; gap: 14px; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 14px; }
.form-grid .field { display: flex; flex-direction: column; gap: 5px; font-size: 13px; font-weight: 500; color: #374151; }
.form-grid .span-2 { grid-column: span 2; }
.form-grid .check { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #374151; }
.form-input { height: 38px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; font-weight: 400; color: #111827; background: #fff; outline: none; width: 100%; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.form-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 720px) {
  .form-grid { grid-template-columns: 1fr; }
  .form-grid .span-2 { grid-column: auto; }
}
</style>
