<script setup lang="ts">
/**
 * FIN-38 Master Unit Bisnis.
 * Satu master untuk Pendapatan dan Pengeluaran. Pemegang admin:view melihat semua unit, pemegang allocation:view
 * melihat unit aktif saja. Dikelola Super Admin (admin:manage). Tidak ada hapus unit:
 * unit hanya dinonaktifkan dan bisa diaktifkan lagi. Unit nonaktif tidak muncul di pilihan form baru.
 */
import { ref, computed, onMounted } from 'vue';
import { apiFetch } from '../services/api';
import { useAuthStore } from '../stores/auth';

type UnitType = 'REVENUE_CENTER' | 'COST_CENTER';
interface Unit {
  id: string;
  code: string;
  name: string;
  type: string;
  managerName: string;
  isActive: boolean;
  updatedAt: string;
  usage?: { activeUsers: number; transactions: number };
}

const TYPE_LABEL: Record<string, string> = {
  REVENUE_CENTER: 'Unit pendapatan',
  COST_CENTER: 'Unit biaya',
};

const auth = useAuthStore();
const canManage = computed(() => auth.hasPermission('admin:manage'));
/** Unit nonaktif dan jumlah pemakaian hanya untuk pengelola master. */
const isMasterViewer = computed(() => auth.hasPermission('admin:view'));

const units = ref<Unit[]>([]);
const loading = ref(false);
const saving = ref(false);
const errorMsg = ref('');
const okMsg = ref('');
const showInactive = ref(true);

const visibleUnits = computed(() => (showInactive.value ? units.value : units.value.filter((u) => u.isActive)));
const activeCount = computed(() => units.value.filter((u) => u.isActive).length);

// Form tambah / ubah
const formOpen = ref(false);
const editingId = ref<string | null>(null);
const form = ref<{ code: string; name: string; type: UnitType; managerName: string }>({ code: '', name: '', type: 'REVENUE_CENTER', managerName: '' });
const formError = ref('');

// Dialog ubah status
const statusUnit = ref<Unit | null>(null);
const statusReason = ref('');
const statusError = ref('');

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    units.value = (await apiFetch<Unit[]>(`/master/business-units${isMasterViewer.value ? '?includeInactive=true' : ''}`)).data;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat unit bisnis.';
  } finally {
    loading.value = false;
  }
}

function openCreate() {
  editingId.value = null;
  form.value = { code: '', name: '', type: 'REVENUE_CENTER', managerName: '' };
  formError.value = '';
  formOpen.value = true;
}

function openEdit(u: Unit) {
  editingId.value = u.id;
  form.value = { code: u.code, name: u.name, type: (u.type as UnitType) in TYPE_LABEL ? (u.type as UnitType) : 'REVENUE_CENTER', managerName: u.managerName };
  formError.value = '';
  formOpen.value = true;
}

async function saveForm() {
  saving.value = true;
  formError.value = '';
  try {
    if (editingId.value) {
      const { name, type, managerName } = form.value;
      await apiFetch(`/master/business-units/${editingId.value}`, { method: 'PUT', body: JSON.stringify({ name, type, managerName }) });
      okMsg.value = `Unit ${form.value.code} tersimpan.`;
    } else {
      const res = await apiFetch<Unit>('/master/business-units', { method: 'POST', body: JSON.stringify(form.value) });
      okMsg.value = `Unit ${res.data.code} ditambahkan.`;
    }
    formOpen.value = false;
    await load();
  } catch (err: any) {
    formError.value = err.message || 'Gagal menyimpan unit.';
  } finally {
    saving.value = false;
  }
}

function openStatus(u: Unit) {
  statusUnit.value = u;
  statusReason.value = '';
  statusError.value = '';
}

async function saveStatus() {
  const u = statusUnit.value;
  if (!u) return;
  saving.value = true;
  statusError.value = '';
  try {
    await apiFetch(`/master/business-units/${u.id}/${u.isActive ? 'deactivate' : 'activate'}`, {
      method: 'POST',
      body: JSON.stringify({ reason: statusReason.value }),
    });
    okMsg.value = `Unit ${u.code} ${u.isActive ? 'dinonaktifkan' : 'diaktifkan lagi'}.`;
    statusUnit.value = null;
    await load();
  } catch (err: any) {
    statusError.value = err.message || 'Gagal mengubah status unit.';
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="mu-page">
    <header class="mu-head">
      <div>
        <h1 class="mu-title">Unit Bisnis</h1>
        <p class="mu-sub">
          Daftar unit yang dipakai input pendapatan, alokasi budget, pengajuan biaya, dan laporan. Unit tidak bisa dihapus.
          Unit nonaktif tidak muncul di pilihan form baru, tetapi datanya tetap ada di laporan.
        </p>
      </div>
      <button v-if="canManage" type="button" class="btn btn-primary" @click="openCreate">Tambah unit</button>
    </header>

    <div v-if="errorMsg" class="mu-alert" role="alert">{{ errorMsg }}</div>
    <div v-if="okMsg" class="mu-ok" role="status">{{ okMsg }}</div>

    <div class="mu-toolbar">
      <span class="mu-muted">{{ activeCount }} aktif dari {{ units.length }} unit</span>
      <label class="mu-check"><input v-model="showInactive" type="checkbox" /> Tampilkan unit nonaktif</label>
    </div>

    <div v-if="loading" class="mu-muted">Memuat unit...</div>
    <div v-else class="mu-table-wrap">
      <table class="mu-table">
        <thead>
          <tr>
            <th>Kode</th>
            <th>Nama unit</th>
            <th>Jenis</th>
            <th>Penanggung jawab</th>
            <th class="mu-num">User aktif</th>
            <th class="mu-num">Transaksi</th>
            <th>Status</th>
            <th v-if="canManage"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!visibleUnits.length">
            <td :colspan="canManage ? 8 : 7" class="mu-muted">Belum ada unit.</td>
          </tr>
          <tr v-for="u in visibleUnits" :key="u.id" :class="{ 'mu-row-off': !u.isActive }">
            <td class="mu-code">{{ u.code }}</td>
            <td>{{ u.name }}</td>
            <td>{{ TYPE_LABEL[u.type] || u.type }}</td>
            <td>{{ u.managerName }}</td>
            <td class="mu-num">{{ u.usage?.activeUsers ?? '-' }}</td>
            <td class="mu-num">{{ u.usage?.transactions ?? '-' }}</td>
            <td>
              <span class="mu-pill" :class="u.isActive ? 'mu-pill-on' : 'mu-pill-off'">{{ u.isActive ? 'Aktif' : 'Nonaktif' }}</span>
            </td>
            <td v-if="canManage" class="mu-actions">
              <button type="button" class="btn btn-sm" @click="openEdit(u)">Ubah</button>
              <button type="button" class="btn btn-sm" @click="openStatus(u)">{{ u.isActive ? 'Nonaktifkan' : 'Aktifkan' }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Form tambah / ubah -->
    <div v-if="formOpen" class="mu-backdrop" @click.self="formOpen = false">
      <form class="mu-dialog" role="dialog" aria-modal="true" aria-labelledby="mu-form-title" @submit.prevent="saveForm">
        <h2 id="mu-form-title" class="mu-h2">{{ editingId ? `Ubah unit ${form.code}` : 'Tambah unit bisnis' }}</h2>
        <div v-if="formError" class="mu-alert" role="alert">{{ formError }}</div>
        <label class="mu-field">
          <span>Kode unit</span>
          <input v-model="form.code" class="input" required minlength="2" maxlength="20" pattern="[A-Za-z0-9-]+" :disabled="!!editingId" placeholder="Contoh: BU-ASRAMA" />
          <small v-if="editingId" class="mu-muted">Kode tidak bisa diubah karena dipakai di nomor dokumen dan laporan.</small>
        </label>
        <label class="mu-field">
          <span>Nama unit</span>
          <input v-model="form.name" class="input" required minlength="3" maxlength="120" />
        </label>
        <label class="mu-field">
          <span>Jenis</span>
          <select v-model="form.type" class="input">
            <option v-for="(label, key) in TYPE_LABEL" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <label class="mu-field">
          <span>Penanggung jawab</span>
          <input v-model="form.managerName" class="input" required minlength="2" maxlength="120" />
        </label>
        <div class="mu-dialog-actions">
          <button type="button" class="btn" :disabled="saving" @click="formOpen = false">Batal</button>
          <button type="submit" class="btn btn-primary" :disabled="saving">{{ saving ? 'Menyimpan...' : 'Simpan' }}</button>
        </div>
      </form>
    </div>

    <!-- Ubah status -->
    <div v-if="statusUnit" class="mu-backdrop" @click.self="statusUnit = null">
      <form class="mu-dialog" role="dialog" aria-modal="true" aria-labelledby="mu-status-title" @submit.prevent="saveStatus">
        <h2 id="mu-status-title" class="mu-h2">{{ statusUnit.isActive ? 'Nonaktifkan' : 'Aktifkan' }} unit {{ statusUnit.code }}</h2>
        <div v-if="statusError" class="mu-alert" role="alert">{{ statusError }}</div>
        <p v-if="statusUnit.isActive" class="mu-muted">
          Unit tidak akan muncul di pilihan form baru dan tidak bisa dipakai untuk data baru. Data yang sudah ada tetap tersimpan dan bisa diselesaikan.
          <strong v-if="statusUnit.usage?.activeUsers">Masih ada {{ statusUnit.usage.activeUsers }} user aktif di unit ini; mereka tidak bisa membuat data baru.</strong>
        </p>
        <label class="mu-field">
          <span>Alasan</span>
          <textarea v-model="statusReason" class="input" rows="3" required minlength="5" maxlength="500"></textarea>
        </label>
        <div class="mu-dialog-actions">
          <button type="button" class="btn" :disabled="saving" @click="statusUnit = null">Batal</button>
          <button type="submit" class="btn btn-primary" :disabled="saving">{{ saving ? 'Menyimpan...' : statusUnit.isActive ? 'Nonaktifkan' : 'Aktifkan' }}</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.mu-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.mu-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.mu-title { margin: 0; font-size: 1.35rem; }
.mu-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 760px; }
.mu-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }
.mu-ok { padding: 10px 12px; border-radius: 8px; background: #e8f6ee; color: #14532d; font-size: 0.88rem; }
.mu-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.mu-check { display: inline-flex; gap: 6px; align-items: center; font-size: 0.86rem; color: #475569; }
.mu-table-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.mu-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.mu-table th, .mu-table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.mu-table thead th { background: #f8fafc; color: #475569; font-weight: 600; }
.mu-row-off td { color: #94a3b8; }
.mu-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.mu-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.mu-actions { display: flex; gap: 6px; justify-content: flex-end; }
.mu-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; }
.mu-pill-on { background: #e8f6ee; color: #14532d; }
.mu-pill-off { background: #f1f5f9; color: #64748b; }
.mu-muted { color: #64748b; font-size: 0.86rem; }
.mu-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.35); display: flex; align-items: center; justify-content: center; z-index: 50; padding: 16px; }
.mu-dialog { background: #fff; border-radius: 12px; padding: 20px; width: min(480px, 100%); display: flex; flex-direction: column; gap: 12px; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.2); }
.mu-h2 { margin: 0; font-size: 1.05rem; }
.mu-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.82rem; color: #475569; }
.mu-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
