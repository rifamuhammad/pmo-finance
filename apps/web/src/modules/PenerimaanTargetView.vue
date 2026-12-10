<script setup lang="ts">
/**
 * FIN-29 Target Pendapatan (GM PMO).
 * Target per unit, per bulan, per jenis (Eksternal / Internal UT). Bulan berjalan dan bulan lalu terkunci.
 * Data dari GET /revenue/targets?year=, disimpan lewat PUT /revenue/targets per unit.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { apiFetch } from '../services/api';
import { useAuthStore } from '../stores/auth';
import { formatRupiah } from '../utils/format';
import CurrencyInput from '../components/CurrencyInput.vue';

interface MonthTarget { month: number; eksternal: number; internalUt: number; total: number; locked: boolean }
interface UnitTarget {
  id: string;
  code: string;
  name: string;
  months: MonthTarget[];
  totalEksternal: number;
  totalInternalUt: number;
  total: number;
  updatedAt: string | null;
}
interface TargetYear {
  year: number;
  currentPeriod: string;
  units: UnitTarget[];
  totals: { eksternal: number; internalUt: number; total: number };
}

const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

const auth = useAuthStore();
const canEdit = computed(() => auth.hasPermission('revenuetarget:create'));

const thisYear = new Date().getFullYear();
const year = ref(thisYear + (new Date().getMonth() === 11 ? 1 : 0));
const yearOptions = computed(() => Array.from({ length: 5 }, (_, i) => thisYear - 1 + i));

const data = ref<TargetYear | null>(null);
const selectedUnitId = ref('');
const draft = ref<Array<{ month: number; eksternal: number; internalUt: number; locked: boolean }>>([]);
const loading = ref(false);
const saving = ref(false);
const errorMsg = ref('');
const okMsg = ref('');

const selectedUnit = computed(() => data.value?.units.find((u) => u.id === selectedUnitId.value) ?? null);
const draftTotals = computed(() => {
  const eksternal = draft.value.reduce((s, m) => s + (Number(m.eksternal) || 0), 0);
  const internalUt = draft.value.reduce((s, m) => s + (Number(m.internalUt) || 0), 0);
  return { eksternal, internalUt, total: eksternal + internalUt };
});
const openMonths = computed(() => draft.value.filter((m) => !m.locked));
const isDirty = computed(() => {
  const u = selectedUnit.value;
  if (!u) return false;
  return draft.value.some((m, i) => m.eksternal !== u.months[i].eksternal || m.internalUt !== u.months[i].internalUt);
});

function resetDraft() {
  const u = selectedUnit.value;
  draft.value = u ? u.months.map((m) => ({ month: m.month, eksternal: m.eksternal, internalUt: m.internalUt, locked: m.locked })) : [];
}

function applyData(next: TargetYear) {
  data.value = next;
  if (!next.units.some((u) => u.id === selectedUnitId.value)) selectedUnitId.value = next.units[0]?.id ?? '';
  resetDraft();
}

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    applyData((await apiFetch<TargetYear>(`/revenue/targets?year=${year.value}`)).data);
  } catch (err: any) {
    data.value = null;
    errorMsg.value = err.message || 'Gagal memuat target pendapatan.';
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!selectedUnit.value || !openMonths.value.length) return;
  saving.value = true;
  errorMsg.value = '';
  okMsg.value = '';
  try {
    const res = await apiFetch<TargetYear>('/revenue/targets', {
      method: 'PUT',
      body: JSON.stringify({
        businessUnitId: selectedUnit.value.id,
        year: year.value,
        months: openMonths.value.map((m) => ({ month: m.month, eksternal: Number(m.eksternal) || 0, internalUt: Number(m.internalUt) || 0 })),
      }),
    });
    applyData(res.data);
    okMsg.value = `Target ${selectedUnit.value?.code ?? ''} tahun ${year.value} tersimpan.`;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal menyimpan target.';
  } finally {
    saving.value = false;
  }
}

function money(n: number): string {
  return n ? formatRupiah(n) : '-';
}

watch(year, load);
watch(selectedUnitId, () => {
  okMsg.value = '';
  resetDraft();
});
onMounted(load);
</script>

<template>
  <div class="tg-page">
    <header class="tg-head">
      <div>
        <h1 class="tg-title">Target Pendapatan</h1>
        <p class="tg-sub">
          Target per unit, per bulan, dipisah Eksternal dan Internal UT. Ditetapkan GM PMO dan dipakai sebagai pembanding di laporan target vs realisasi.
          Target bulan yang sudah berjalan tidak bisa diubah.
        </p>
      </div>
      <label class="tg-field">
        <span>Tahun</span>
        <select v-model.number="year" class="input">
          <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}</option>
        </select>
      </label>
    </header>

    <div v-if="errorMsg" class="tg-alert" role="alert">{{ errorMsg }}</div>
    <div v-if="okMsg" class="tg-ok" role="status">{{ okMsg }}</div>

    <div v-if="loading" class="tg-muted">Memuat target...</div>
    <template v-else-if="data">
      <h2 class="tg-h2">Ringkasan tahun {{ data.year }}</h2>
      <div class="tg-table-wrap">
        <table class="tg-table">
          <thead>
            <tr>
              <th>Unit</th>
              <th class="tg-num">Eksternal</th>
              <th class="tg-num">Internal UT</th>
              <th class="tg-num">Total setahun</th>
              <th>Terakhir diubah</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="u in data.units"
              :key="u.id"
              class="tg-row-click"
              :class="{ 'tg-row-active': u.id === selectedUnitId }"
              @click="selectedUnitId = u.id"
            >
              <td>{{ u.code }} · {{ u.name }}</td>
              <td class="tg-num">{{ money(u.totalEksternal) }}</td>
              <td class="tg-num">{{ money(u.totalInternalUt) }}</td>
              <td class="tg-num"><strong>{{ money(u.total) }}</strong></td>
              <td class="tg-muted">{{ u.updatedAt ? new Date(u.updatedAt).toLocaleString('id-ID') : 'Belum diisi' }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <th>Total</th>
              <th class="tg-num">{{ money(data.totals.eksternal) }}</th>
              <th class="tg-num">{{ money(data.totals.internalUt) }}</th>
              <th class="tg-num">{{ money(data.totals.total) }}</th>
              <th></th>
            </tr>
          </tfoot>
        </table>
      </div>

      <template v-if="selectedUnit">
        <div class="tg-unit-head">
          <h2 class="tg-h2">Target bulanan {{ selectedUnit.code }} · {{ selectedUnit.name }}</h2>
          <div v-if="canEdit" class="tg-actions">
            <button type="button" class="btn" :disabled="saving || !isDirty" @click="resetDraft">Batalkan perubahan</button>
            <button type="button" class="btn btn-primary" :disabled="saving || !isDirty || !openMonths.length" @click="save">
              {{ saving ? 'Menyimpan...' : 'Simpan target' }}
            </button>
          </div>
        </div>
        <p v-if="canEdit && !openMonths.length" class="tg-muted">Semua bulan di tahun {{ year }} sudah berjalan, target tidak bisa diubah lagi.</p>
        <div class="tg-table-wrap">
          <table class="tg-table">
            <thead>
              <tr>
                <th>Bulan</th>
                <th class="tg-num tg-input-col">Eksternal (Rp)</th>
                <th class="tg-num tg-input-col">Internal UT (Rp)</th>
                <th class="tg-num">Total</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="m in draft" :key="m.month">
                <td>{{ MONTHS[m.month - 1] }}</td>
                <td class="tg-num">
                  <CurrencyInput v-if="canEdit && !m.locked" v-model="m.eksternal" :min="0" :id="`tg-eks-${m.month}`" />
                  <span v-else>{{ money(m.eksternal) }}</span>
                </td>
                <td class="tg-num">
                  <CurrencyInput v-if="canEdit && !m.locked" v-model="m.internalUt" :min="0" :id="`tg-int-${m.month}`" />
                  <span v-else>{{ money(m.internalUt) }}</span>
                </td>
                <td class="tg-num"><strong>{{ money((Number(m.eksternal) || 0) + (Number(m.internalUt) || 0)) }}</strong></td>
                <td>
                  <span class="tg-pill" :class="m.locked ? 'tg-pill-lock' : 'tg-pill-open'">{{ m.locked ? 'Terkunci' : 'Bisa diubah' }}</span>
                </td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <th>Total setahun</th>
                <th class="tg-num">{{ money(draftTotals.eksternal) }}</th>
                <th class="tg-num">{{ money(draftTotals.internalUt) }}</th>
                <th class="tg-num">{{ money(draftTotals.total) }}</th>
                <th></th>
              </tr>
            </tfoot>
          </table>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.tg-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.tg-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.tg-title { margin: 0; font-size: 1.35rem; }
.tg-sub { margin: 4px 0 0; color: #64748b; font-size: 0.9rem; max-width: 760px; }
.tg-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; color: #475569; min-width: 120px; }
.tg-alert { padding: 10px 12px; border-radius: 8px; background: #fdecec; color: #9b1c1c; font-size: 0.88rem; }
.tg-ok { padding: 10px 12px; border-radius: 8px; background: #e8f6ee; color: #14532d; font-size: 0.88rem; }
.tg-h2 { margin: 8px 0 0; font-size: 1rem; }
.tg-unit-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
.tg-actions { display: flex; gap: 8px; }
.tg-table-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.tg-table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
.tg-table th, .tg-table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.tg-table thead th { background: #f8fafc; color: #475569; font-weight: 600; }
.tg-table tfoot th { background: #f8fafc; }
.tg-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.tg-input-col { width: 220px; }
.tg-row-click { cursor: pointer; }
.tg-row-click:hover { background: #f8fafc; }
.tg-row-active { background: #eef2ff !important; }
.tg-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; }
.tg-pill-lock { background: #f1f5f9; color: #475569; }
.tg-pill-open { background: #e8f6ee; color: #14532d; }
.tg-muted { color: #64748b; font-size: 0.88rem; }
</style>
