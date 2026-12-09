<script setup lang="ts">
/**
 * FIN-24 Alokasi Budget Unit.
 * Bendahara membagi dana block grant yang sudah dikonfirmasi GM PMO ke tiap unit.
 * Manager Unit hanya melihat alokasi unitnya sendiri, tanpa total dana PMO.
 */
import { ref, computed, watch, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';
import CoaCombobox, { type CoaAccountItem } from '../../components/CoaCombobox.vue';

interface Allocation {
  budgetId: string;
  docNumber: string;
  title: string;
  status: string;
  businessUnit: { id: string; code: string; name: string };
  allocated: number;
  used: number;
  available: number;
  createdByName: string;
}
interface Source {
  id: string;
  code: string;
  fiscalYear: number;
  stage: string;
  receivedDate: string;
  amount: number | null;
  allocated: number | null;
  remaining: number | null;
  allocations: Allocation[];
}
interface Master {
  businessUnits: { id: string; code: string; name: string }[];
  costCenters: { id: string; code: string; name: string; businessUnitId: string }[];
  chartOfAccounts: CoaAccountItem[];
}

const props = defineProps<{ master: Master; openFor?: string }>();
const emit = defineEmits<{ (e: 'allocated', docNumber: string): void }>();

const auth = useAuthStore();
const canAllocate = computed(() => auth.hasPermission('budget:allocate'));

const loading = ref(true);
const loadError = ref('');
const sources = ref<Source[]>([]);
const showAll = ref(false);

const CATEGORIES = [
  { value: 'OPEX', label: 'OPEX (Operasional)' },
  { value: 'CAPEX', label: 'CAPEX (Investasi Modal)' },
  { value: 'PENGADAAN', label: 'Pengadaan Barang dan Jasa' },
  { value: 'PEGAWAI', label: 'Pegawai' },
  { value: 'MODAL_KERJA', label: 'Modal Kerja' },
  { value: 'PAJAK', label: 'Pajak' },
];

// Yang masih punya sisa ditampilkan dulu. Yang sudah habis dialokasikan bisa dibuka lewat tombol.
const visibleSources = computed(() =>
  showAll.value ? sources.value : sources.value.filter((s) => s.remaining === null || s.remaining > 0 || s.allocations.length === 0)
);
const hiddenCount = computed(() => sources.value.length - visibleSources.value.length);

function pct(s: Source) {
  if (!s.amount) return 0;
  return Math.min(100, Math.round(((s.allocated ?? 0) / s.amount) * 100));
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.get<Source[]>('/budgets/block-grant-allocation');
    sources.value = res.data ?? [];
  } catch (err) {
    loadError.value = err instanceof ApiClientError ? err.message : 'Gagal memuat dana block grant.';
  } finally {
    loading.value = false;
  }
}

// ---------------- Form alokasi ----------------
type Line = { costCenterId: string; accountCode: string; category: string; description: string; allocatedAmount: number };
const formOpen = ref(false);
const saving = ref(false);
const formError = ref('');
const form = ref({ blockGrantId: '', businessUnitId: '', notes: '', lines: [] as Line[] });

const emptyLine = (): Line => ({ costCenterId: '', accountCode: '', category: 'OPEX', description: '', allocatedAmount: 0 });

const target = computed(() => sources.value.find((s) => s.id === form.value.blockGrantId) ?? null);
const formTotal = computed(() => form.value.lines.reduce((sum, l) => sum + (Number(l.allocatedAmount) || 0), 0));
const remainingAfter = computed(() => (target.value?.remaining ?? 0) - formTotal.value);
const unitCostCenters = computed(() =>
  props.master.costCenters.filter((c) => c.businessUnitId === form.value.businessUnitId)
);
const selectableSources = computed(() => sources.value.filter((s) => (s.remaining ?? 0) > 0));

watch(
  () => form.value.businessUnitId,
  () => {
    const only = unitCostCenters.value.length === 1 ? unitCostCenters.value[0].id : '';
    for (const l of form.value.lines) {
      if (!unitCostCenters.value.some((c) => c.id === l.costCenterId)) l.costCenterId = only;
    }
  }
);

function openForm(blockGrantId = '') {
  const fallback = selectableSources.value[0]?.id ?? '';
  form.value = {
    blockGrantId: selectableSources.value.some((s) => s.id === blockGrantId) ? blockGrantId : fallback,
    businessUnitId: '',
    notes: '',
    lines: [emptyLine()],
  };
  formError.value = '';
  formOpen.value = true;
}

function addLine() {
  const l = emptyLine();
  if (unitCostCenters.value.length === 1) l.costCenterId = unitCostCenters.value[0].id;
  form.value.lines.push(l);
}

function fillRemaining(idx: number) {
  const others = form.value.lines.reduce((sum, l, i) => (i === idx ? sum : sum + (Number(l.allocatedAmount) || 0)), 0);
  form.value.lines[idx].allocatedAmount = Math.max(0, (target.value?.remaining ?? 0) - others);
}

async function save() {
  formError.value = '';
  if (remainingAfter.value < 0) {
    formError.value = `Total alokasi melebihi sisa dana ${target.value?.code}. Kurangi nominalnya dulu.`;
    return;
  }
  saving.value = true;
  try {
    const res = await api.post<{ docNumber: string }>('/budgets/block-grant-allocation', {
      blockGrantId: form.value.blockGrantId,
      businessUnitId: form.value.businessUnitId,
      notes: form.value.notes.trim() || undefined,
      lines: form.value.lines.map((l) => ({ ...l, description: l.description.trim() })),
    });
    formOpen.value = false;
    await load();
    emit('allocated', res.data?.docNumber ?? '');
  } catch (err) {
    formError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan alokasi.';
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  await load();
  if (props.openFor && canAllocate.value) openForm(props.openFor);
});

defineExpose({ reload: load });
</script>

<template>
  <section class="alk-card" aria-label="Alokasi Dana Block Grant">
    <div class="alk-head">
      <div>
        <h2 class="alk-title">Alokasi Dana Block Grant</h2>
        <p class="alk-sub" v-if="canAllocate">
          Bagi dana block grant yang sudah dikonfirmasi GM PMO ke tiap unit. Total alokasi tidak bisa melebihi dananya.
        </p>
        <p class="alk-sub" v-else>Anggaran unit yang dialokasikan Bendahara dari dana block grant.</p>
      </div>
      <button v-if="canAllocate && selectableSources.length" type="button" class="pill-btn-navy" @click="openForm()">
        + Alokasikan ke Unit
      </button>
    </div>

    <AlertBanner v-if="loadError" variant="danger" title="Gagal" :message="loadError" @dismiss="loadError = ''" />
    <div v-if="loading" class="alk-empty">Memuat dana block grant...</div>
    <div v-else-if="sources.length === 0" class="alk-empty">
      Belum ada block grant yang dikonfirmasi GM PMO. Dana bisa dialokasikan setelah dicocokkan dan dikonfirmasi di menu
      <router-link to="/pengeluaran/block-grant">Dana Block Grant</router-link>.
    </div>

    <div v-else class="alk-list">
      <article v-for="s in visibleSources" :key="s.id" class="alk-item">
        <div class="alk-item-head">
          <div>
            <div class="mono-code">{{ s.code }}</div>
            <div class="cell-sub">{{ s.stage }} {{ s.fiscalYear }}</div>
          </div>
          <div v-if="s.amount !== null" class="alk-figures">
            <div><span class="cell-sub">Dana</span><strong>{{ formatRupiah(s.amount) }}</strong></div>
            <div><span class="cell-sub">Sudah dialokasikan</span><strong>{{ formatRupiah(s.allocated ?? 0) }}</strong></div>
            <div>
              <span class="cell-sub">Sisa</span>
              <strong :class="{ 'text-done': s.remaining === 0 }">{{ formatRupiah(s.remaining ?? 0) }}</strong>
            </div>
          </div>
          <button
            v-if="canAllocate && (s.remaining ?? 0) > 0"
            type="button"
            class="pill-btn-soft"
            @click="openForm(s.id)"
          >
            Alokasikan
          </button>
        </div>
        <div v-if="s.amount !== null" class="alk-bar" :title="`${pct(s)}% sudah dialokasikan`">
          <span :style="{ width: `${pct(s)}%` }"></span>
        </div>

        <table v-if="s.allocations.length" class="clean-table compact">
          <thead>
            <tr>
              <th>Unit</th>
              <th>Dokumen</th>
              <th class="col-num">Dialokasikan</th>
              <th class="col-num">Terpakai</th>
              <th class="col-num">Sisa Unit</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in s.allocations" :key="a.budgetId">
              <td>{{ a.businessUnit.name }}</td>
              <td><span class="mono-code">{{ a.docNumber }}</span></td>
              <td class="col-num">{{ formatRupiah(a.allocated) }}</td>
              <td class="col-num">{{ formatRupiah(a.used) }}</td>
              <td class="col-num">{{ formatRupiah(a.available) }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cell-sub alk-none">Belum dialokasikan ke unit mana pun.</p>
      </article>

      <button v-if="hiddenCount > 0 || showAll" type="button" class="alk-toggle" @click="showAll = !showAll">
        {{ showAll ? 'Sembunyikan yang sudah habis dialokasikan' : `Tampilkan ${hiddenCount} block grant yang sudah habis dialokasikan` }}
      </button>
    </div>

    <ModalDialog :open="formOpen" title="Alokasikan Dana ke Unit" maxWidth="860px" @close="formOpen = false">
      <form class="modal-body" @submit.prevent="save">
        <AlertBanner v-if="formError" variant="danger" title="Belum bisa disimpan" :message="formError" @dismiss="formError = ''" />
        <div class="form-row-2">
          <div class="field">
            <label class="form-label" for="alk-bg">Sumber Dana</label>
            <select id="alk-bg" v-model="form.blockGrantId" class="form-input" required>
              <option v-for="s in selectableSources" :key="s.id" :value="s.id">
                {{ s.code }} · {{ s.stage }} {{ s.fiscalYear }} · sisa {{ formatRupiah(s.remaining ?? 0) }}
              </option>
            </select>
          </div>
          <div class="field">
            <label class="form-label" for="alk-unit">Unit</label>
            <select id="alk-unit" v-model="form.businessUnitId" class="form-input" required>
              <option value="" disabled>Pilih unit</option>
              <option v-for="u in master.businessUnits" :key="u.id" :value="u.id">{{ u.name }}</option>
            </select>
          </div>
        </div>

        <div class="alk-lines">
          <div class="alk-lines-head">
            <span class="form-label">Mata Anggaran</span>
            <button type="button" class="link-btn" :disabled="!form.businessUnitId" @click="addLine">+ Tambah baris</button>
          </div>
          <p v-if="!form.businessUnitId" class="cell-sub">Pilih unit dulu supaya cost center unitnya muncul.</p>
          <div v-for="(l, idx) in form.lines" :key="idx" class="alk-line">
            <div class="field">
              <label class="form-label" :for="`alk-cc-${idx}`">Cost Center</label>
              <select :id="`alk-cc-${idx}`" v-model="l.costCenterId" class="form-input" required :disabled="!form.businessUnitId">
                <option value="" disabled>Pilih</option>
                <option v-for="c in unitCostCenters" :key="c.id" :value="c.id">{{ c.code }} · {{ c.name }}</option>
              </select>
            </div>
            <div class="field">
              <label class="form-label" :for="`alk-coa-${idx}`">Akun</label>
              <CoaCombobox :id="`alk-coa-${idx}`" v-model="l.accountCode" :accounts="master.chartOfAccounts" restrict-type="EXPENSE" placeholder="Pilih akun beban" required />
            </div>
            <div class="field">
              <label class="form-label" :for="`alk-cat-${idx}`">Kategori</label>
              <select :id="`alk-cat-${idx}`" v-model="l.category" class="form-input" required>
                <option v-for="c in CATEGORIES" :key="c.value" :value="c.value">{{ c.label }}</option>
              </select>
            </div>
            <div class="field alk-desc">
              <label class="form-label" :for="`alk-desc-${idx}`">Uraian</label>
              <input :id="`alk-desc-${idx}`" v-model="l.description" class="form-input" minlength="3" maxlength="200" required placeholder="Contoh: Operasional Triwulan 1" />
            </div>
            <div class="field">
              <label class="form-label" :for="`alk-amt-${idx}`">Nominal (Rp)</label>
              <CurrencyInput :id="`alk-amt-${idx}`" v-model="l.allocatedAmount" :min="0" required />
              <button type="button" class="link-btn small" @click="fillRemaining(idx)">Isi dengan sisa dana</button>
            </div>
            <button
              v-if="form.lines.length > 1"
              type="button"
              class="alk-remove"
              :aria-label="`Hapus baris ${idx + 1}`"
              @click="form.lines.splice(idx, 1)"
            >
              ×
            </button>
          </div>
        </div>

        <div class="field">
          <label class="form-label" for="alk-notes">Catatan (opsional)</label>
          <textarea id="alk-notes" v-model="form.notes" class="form-input alk-notes" rows="2" maxlength="1000" />
        </div>

        <div v-if="target" class="alk-summary" :class="{ over: remainingAfter < 0 }">
          <div><span class="cell-sub">Sisa dana {{ target.code }}</span><strong>{{ formatRupiah(target.remaining ?? 0) }}</strong></div>
          <div><span class="cell-sub">Dialokasikan sekarang</span><strong>{{ formatRupiah(formTotal) }}</strong></div>
          <div>
            <span class="cell-sub">Sisa setelah ini</span>
            <strong>{{ formatRupiah(remainingAfter) }}</strong>
          </div>
        </div>
        <p v-if="remainingAfter < 0" class="alk-over-text">Total melebihi sisa dana. Kurangi nominal sebelum menyimpan.</p>

        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="saving" @click="formOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="saving || remainingAfter < 0 || formTotal <= 0">
            {{ saving ? 'Menyimpan...' : 'Simpan Alokasi' }}
          </button>
        </div>
      </form>
    </ModalDialog>
  </section>
</template>

<style scoped>
.alk-card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.alk-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.alk-title { margin: 0; font-size: 16px; font-weight: 600; color: #111827; }
.alk-sub { margin: 2px 0 0; font-size: 13px; color: #6b7280; max-width: 640px; line-height: 1.45; }
.alk-empty { padding: 14px 0; font-size: 13.5px; color: #6b7280; }
.alk-empty a { color: #034693; font-weight: 500; }
.alk-list { display: flex; flex-direction: column; gap: 12px; }
.alk-item { border: 1px solid #eef0f3; border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.alk-item-head { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
.alk-item-head > div:first-child { min-width: 150px; }
.alk-figures { display: flex; gap: 28px; flex: 1; flex-wrap: wrap; }
.alk-figures > div, .alk-summary > div { display: flex; flex-direction: column; gap: 2px; }
.alk-figures strong, .alk-summary strong { font-size: 14px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.text-done { color: #059669 !important; }
.alk-bar { height: 6px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
.alk-bar span { display: block; height: 100%; background: #034693; border-radius: 999px; transition: width 200ms ease; }
.alk-none { margin: 0; }
.alk-toggle { align-self: flex-start; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 8px 10px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 9px 10px; border-bottom: 1px solid #f3f4f6; color: #111827; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 500; color: #034693; }
.cell-sub { font-size: 12px; color: #6b7280; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.form-row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input {
  height: 38px;
  padding: 0 10px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 13.5px;
  color: #111827;
  background: #ffffff;
  outline: none;
  width: 100%;
}
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.form-input:disabled { background: #f9fafb; color: #6b7280; }
.alk-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }
.alk-lines { display: flex; flex-direction: column; gap: 10px; }
.alk-lines-head { display: flex; justify-content: space-between; align-items: center; }
.alk-line {
  position: relative;
  display: grid;
  grid-template-columns: 1.2fr 1.4fr 1fr;
  gap: 10px 12px;
  padding: 12px 36px 12px 12px;
  border: 1px solid #eef0f3;
  border-radius: 10px;
  background: #fafbfc;
}
.alk-desc { grid-column: span 2; }
.alk-remove {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 24px;
  height: 24px;
  border: none;
  background: none;
  color: #9ca3af;
  font-size: 18px;
  cursor: pointer;
  border-radius: 6px;
}
.alk-remove:hover { background: #f3f4f6; color: #b91c1c; }
.link-btn { background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }
.link-btn:disabled { color: #9ca3af; cursor: not-allowed; }
.link-btn.small { align-self: flex-start; font-size: 12px; }
.alk-summary { display: flex; gap: 28px; flex-wrap: wrap; padding: 12px 14px; border-radius: 10px; background: #f3f6fb; }
.alk-summary.over { background: #fef2f2; }
.alk-summary.over > div:last-child strong { color: #b91c1c; }
.alk-over-text { margin: -6px 0 0; font-size: 12.5px; color: #b91c1c; }

.pill-btn-navy,
.pill-btn-soft { height: 36px; border-radius: 8px; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy { padding: 0 16px; border: 1px solid #034693; background: #034693; color: #ffffff; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft { padding: 0 14px; border: 1px solid #e5e7eb; background: #ffffff; color: #111827; }
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-navy:disabled,
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }

@media (max-width: 760px) {
  .form-row-2, .alk-line { grid-template-columns: 1fr; }
  .alk-desc { grid-column: auto; }
}
</style>
