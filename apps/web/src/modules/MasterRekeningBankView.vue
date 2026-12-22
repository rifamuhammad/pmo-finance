<script setup lang="ts">
/**
 * FIN-39 Master Rekening Bank, dipakai bersama Pendapatan dan Pengeluaran.
 * Satu master untuk Pendapatan dan Pengeluaran. Pemegang admin:view melihat semua rekening, pemegang
 * reconciliation:view atau revenue:view melihat rekening aktif saja. Dikelola Super Admin (admin:manage). Tidak ada hapus: rekening dinonaktifkan
 * dan bisa diaktifkan lagi. Akun GL dipilih dari COA Kas dan Bank (1101).
 */
import { ref, computed, onMounted } from 'vue';
import { apiFetch } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { formatRupiah } from '../utils/format';

type Domain = 'PENERIMAAN' | 'PENGELUARAN';
interface Account {
  id: string;
  code: string;
  bankName: string;
  accountNumberMasked: string;
  accountHolder: string;
  domain: Domain;
  glAccountCode: string;
  glAccountName: string | null;
  businessUnitId: string;
  businessUnitCode: string | null;
  businessUnitName: string | null;
  currentBalance: number;
  isActive: boolean;
  usage?: { transactions: number; statementImports: number };
}

const DOMAIN_LABEL: Record<Domain, string> = { PENERIMAAN: 'Penerimaan', PENGELUARAN: 'Pengeluaran' };

const auth = useAuthStore();
const canManage = computed(() => auth.hasPermission('admin:manage'));
/** Rekening nonaktif, pilihan akun GL, dan jumlah pemakaian hanya untuk pengelola master. */
const isMasterViewer = computed(() => auth.hasPermission('admin:view'));

const accounts = ref<Account[]>([]);
const glOptions = ref<Array<{ code: string; name: string }>>([]);
const units = ref<Array<{ id: string; code: string; name: string; isActive: boolean }>>([]);
const loading = ref(false);
const saving = ref(false);
const errorMsg = ref('');
const okMsg = ref('');
const domainFilter = ref<'' | Domain>('');
const showInactive = ref(true);

const visible = computed(() =>
  accounts.value.filter((a) => (showInactive.value || a.isActive) && (!domainFilter.value || a.domain === domainFilter.value))
);
const activeUnits = computed(() => units.value.filter((u) => u.isActive !== false));

const emptyForm = () => ({
  code: '',
  bankName: '',
  accountNumberMasked: '',
  accountHolder: '',
  businessUnitId: '',
  glAccountCode: '',
  domain: 'PENERIMAAN' as Domain,
});
const formOpen = ref(false);
const editing = ref<Account | null>(null);
const form = ref(emptyForm());
const formError = ref('');
const domainLocked = computed(() => !!editing.value && ((editing.value.usage?.transactions ?? 0) + (editing.value.usage?.statementImports ?? 0)) > 0);

const statusAccount = ref<Account | null>(null);
const statusReason = ref('');
const statusError = ref('');

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    if (!isMasterViewer.value) {
      accounts.value = (await apiFetch<Account[]>('/master/bank-accounts')).data;
      return;
    }
    const [acc, gl, ov] = await Promise.all([
      apiFetch<Account[]>('/master/bank-accounts?includeInactive=true'),
      apiFetch<Array<{ code: string; name: string }>>('/master/bank-accounts/gl-options'),
      apiFetch<{ businessUnits: any[] }>('/master/overview'),
    ]);
    accounts.value = acc.data;
    glOptions.value = gl.data;
    units.value = ov.data.businessUnits || [];
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat rekening bank.';
  } finally {
    loading.value = false;
  }
}

function openCreate() {
  editing.value = null;
  form.value = emptyForm();
  form.value.businessUnitId = activeUnits.value.find((u) => u.code === 'KSU')?.id ?? activeUnits.value[0]?.id ?? '';
  formError.value = '';
  formOpen.value = true;
}

function openEdit(a: Account) {
  editing.value = a;
  form.value = {
    code: a.code,
    bankName: a.bankName,
    accountNumberMasked: a.accountNumberMasked,
    accountHolder: a.accountHolder,
    businessUnitId: a.businessUnitId,
    glAccountCode: a.glAccountCode,
    domain: a.domain,
  };
  formError.value = '';
  formOpen.value = true;
}

async function saveForm() {
  saving.value = true;
  formError.value = '';
  try {
    if (editing.value) {
      const { code: _code, domain, ...rest } = form.value;
      const body = domainLocked.value ? rest : { ...rest, domain };
      await apiFetch(`/master/bank-accounts/${editing.value.id}`, { method: 'PUT', body: JSON.stringify(body) });
      okMsg.value = `Rekening ${form.value.code} tersimpan.`;
    } else {
      const res = await apiFetch<Account>('/master/bank-accounts', { method: 'POST', body: JSON.stringify(form.value) });
      okMsg.value = `Rekening ${res.data.code} ditambahkan.`;
    }
    formOpen.value = false;
    await load();
  } catch (err: any) {
    formError.value = err.message || 'Gagal menyimpan rekening.';
  } finally {
    saving.value = false;
  }
}

function openStatus(a: Account) {
  statusAccount.value = a;
  statusReason.value = '';
  statusError.value = '';
}

async function saveStatus() {
  const a = statusAccount.value;
  if (!a) return;
  saving.value = true;
  statusError.value = '';
  try {
    await apiFetch(`/master/bank-accounts/${a.id}/${a.isActive ? 'deactivate' : 'activate'}`, {
      method: 'POST',
      body: JSON.stringify({ reason: statusReason.value }),
    });
    okMsg.value = `Rekening ${a.code} ${a.isActive ? 'dinonaktifkan' : 'diaktifkan lagi'}.`;
    statusAccount.value = null;
    await load();
  } catch (err: any) {
    statusError.value = err.message || 'Gagal mengubah status rekening.';
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="rb-page">
    <header class="rb-head">
      <div>
        <h1 class="rb-title">Rekening Bank</h1>
        <p class="rb-sub">
          Rekening PMO yang dipakai pemeriksaan rekening pendapatan, rekonsiliasi block grant, dan pencatatan pengeluaran.
          Rekening tidak bisa dihapus. Rekening nonaktif tidak muncul di pilihan form transaksi.
        </p>
      </div>
      <button v-if="canManage" type="button" class="btn btn-primary" @click="openCreate">Tambah rekening</button>
    </header>

    <div v-if="errorMsg" class="rb-alert" role="alert">{{ errorMsg }}</div>
    <div v-if="okMsg" class="rb-ok" role="status">{{ okMsg }}</div>

    <div class="rb-toolbar">
      <label class="rb-field-inline">
        <span>Peruntukan</span>
        <select v-model="domainFilter" class="input">
          <option value="">Semua</option>
          <option value="PENERIMAAN">Penerimaan</option>
          <option value="PENGELUARAN">Pengeluaran</option>
        </select>
      </label>
      <label class="rb-check"><input v-model="showInactive" type="checkbox" /> Tampilkan rekening nonaktif</label>
    </div>

    <div v-if="loading" class="rb-muted">Memuat rekening...</div>
    <div v-else class="rb-table-wrap">
      <table class="rb-table">
        <thead>
          <tr>
            <th>Kode</th>
            <th>Bank dan nomor</th>
            <th>Atas nama</th>
            <th>Peruntukan</th>
            <th>Akun GL</th>
            <th>Unit</th>
            <th class="rb-num">Saldo</th>
            <th class="rb-num">Dipakai</th>
            <th>Status</th>
            <th v-if="canManage"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!visible.length">
            <td :colspan="canManage ? 10 : 9" class="rb-muted">Belum ada rekening pada filter ini.</td>
          </tr>
          <tr v-for="a in visible" :key="a.id" :class="{ 'rb-row-off': !a.isActive }">
            <td class="rb-mono">{{ a.code }}</td>
            <td>
              {{ a.bankName }}
              <div class="rb-mono rb-muted">{{ a.accountNumberMasked }}</div>
            </td>
            <td>{{ a.accountHolder }}</td>
            <td>{{ DOMAIN_LABEL[a.domain] }}</td>
            <td>
              <span class="rb-mono">{{ a.glAccountCode }}</span>
              <div v-if="a.glAccountName" class="rb-muted">{{ a.glAccountName }}</div>
            </td>
            <td>{{ a.businessUnitCode ? $unit(a.businessUnitCode) : '-' }}</td>
            <td class="rb-num">{{ formatRupiah(a.currentBalance) }}</td>
            <td class="rb-num">
              {{ a.usage ? a.usage.transactions + a.usage.statementImports : '-' }}
            </td>
            <td>
              <span class="rb-pill" :class="a.isActive ? 'rb-pill-on' : 'rb-pill-off'">{{ a.isActive ? 'Aktif' : 'Nonaktif' }}</span>
            </td>
            <td v-if="canManage" class="rb-actions">
              <button type="button" class="btn btn-sm" @click="openEdit(a)">Ubah</button>
              <button type="button" class="btn btn-sm" @click="openStatus(a)">{{ a.isActive ? 'Nonaktifkan' : 'Aktifkan' }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Form tambah / ubah -->
    <div v-if="formOpen" class="rb-backdrop" @click.self="formOpen = false">
      <form class="rb-dialog" role="dialog" aria-modal="true" aria-labelledby="rb-form-title" @submit.prevent="saveForm">
        <h2 id="rb-form-title" class="rb-h2">{{ editing ? `Ubah rekening ${form.code}` : 'Tambah rekening bank' }}</h2>
        <div v-if="formError" class="rb-alert" role="alert">{{ formError }}</div>
        <div class="rb-grid">
          <label class="rb-field">
            <span>Kode rekening</span>
            <input v-model="form.code" class="input" required minlength="3" maxlength="20" pattern="[A-Za-z0-9-]+" :disabled="!!editing" placeholder="Contoh: BNK-BRI-01" />
          </label>
          <label class="rb-field">
            <span>Peruntukan</span>
            <select v-model="form.domain" class="input" :disabled="domainLocked">
              <option value="PENERIMAAN">Penerimaan</option>
              <option value="PENGELUARAN">Pengeluaran</option>
            </select>
            <small v-if="domainLocked" class="rb-muted">Tidak bisa diubah karena rekening sudah dipakai transaksi.</small>
          </label>
        </div>
        <label class="rb-field">
          <span>Nama bank dan keterangan</span>
          <input v-model="form.bankName" class="input" required minlength="3" maxlength="120" />
        </label>
        <div class="rb-grid">
          <label class="rb-field">
            <span>Nomor rekening</span>
            <input v-model="form.accountNumberMasked" class="input rb-mono" required minlength="5" maxlength="40" pattern="[0-9.\-* ]+" />
          </label>
          <label class="rb-field">
            <span>Atas nama</span>
            <input v-model="form.accountHolder" class="input" required minlength="3" maxlength="120" />
          </label>
        </div>
        <div class="rb-grid">
          <label class="rb-field">
            <span>Akun GL (Kas dan Bank)</span>
            <select v-model="form.glAccountCode" class="input" required>
              <option value="" disabled>Pilih akun</option>
              <option v-for="g in glOptions" :key="g.code" :value="g.code">{{ $unit(g) }}</option>
            </select>
          </label>
          <label class="rb-field">
            <span>Unit pemilik</span>
            <select v-model="form.businessUnitId" class="input" required>
              <option v-for="u in activeUnits" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
            </select>
          </label>
        </div>
        <p v-if="!editing" class="rb-muted">Saldo awal 0. Saldo bergerak dari transaksi, tidak diisi di master.</p>
        <div class="rb-dialog-actions">
          <button type="button" class="btn" :disabled="saving" @click="formOpen = false">Batal</button>
          <button type="submit" class="btn btn-primary" :disabled="saving">{{ saving ? 'Menyimpan...' : 'Simpan' }}</button>
        </div>
      </form>
    </div>

    <!-- Ubah status -->
    <div v-if="statusAccount" class="rb-backdrop" @click.self="statusAccount = null">
      <form class="rb-dialog" role="dialog" aria-modal="true" aria-labelledby="rb-status-title" @submit.prevent="saveStatus">
        <h2 id="rb-status-title" class="rb-h2">{{ statusAccount.isActive ? 'Nonaktifkan' : 'Aktifkan' }} rekening {{ statusAccount.code }}</h2>
        <div v-if="statusError" class="rb-alert" role="alert">{{ statusError }}</div>
        <p v-if="statusAccount.isActive" class="rb-muted">
          Rekening tidak akan muncul di pilihan form transaksi. Transaksi dan mutasi yang sudah ada tetap tersimpan.
        </p>
        <label class="rb-field">
          <span>Alasan</span>
          <textarea v-model="statusReason" class="input" rows="3" required minlength="5" maxlength="500"></textarea>
        </label>
        <div class="rb-dialog-actions">
          <button type="button" class="btn" :disabled="saving" @click="statusAccount = null">Batal</button>
          <button type="submit" class="btn btn-primary" :disabled="saving">{{ saving ? 'Menyimpan...' : statusAccount.isActive ? 'Nonaktifkan' : 'Aktifkan' }}</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.rb-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.rb-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.rb-title { margin: 0; font-size: 1.35rem; }
.rb-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 760px; }
.rb-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }
.rb-ok { padding: 10px 12px; border-radius: 8px; background: #e8f6ee; color: #14532d; font-size: 0.88rem; }
.rb-toolbar { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
.rb-field-inline { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; color: #475569; min-width: 160px; }
.rb-check { display: inline-flex; gap: 6px; align-items: center; font-size: 0.86rem; color: #475569; }
.rb-table-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.rb-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.rb-table th, .rb-table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; vertical-align: top; }
.rb-table thead th { background: #f8fafc; color: #475569; font-weight: 600; white-space: nowrap; }
.rb-row-off td { color: #94a3b8; }
.rb-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.rb-num { text-align: right !important; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rb-actions { display: flex; gap: 6px; justify-content: flex-end; white-space: nowrap; }
.rb-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; }
.rb-pill-on { background: #e8f6ee; color: #14532d; }
.rb-pill-off { background: #f1f5f9; color: #64748b; }
.rb-muted { color: #64748b; font-size: 0.82rem; }
.rb-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.35); display: flex; align-items: center; justify-content: center; z-index: 50; padding: 16px; }
.rb-dialog { background: #fff; border-radius: 12px; padding: 20px; width: min(600px, 100%); max-height: 90vh; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.2); }
.rb-h2 { margin: 0; font-size: 1.05rem; }
.rb-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.rb-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.82rem; color: #475569; }
.rb-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 560px) { .rb-grid { grid-template-columns: 1fr; } }
</style>
