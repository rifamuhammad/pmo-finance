<script setup lang="ts">
/**
 * FIN-24 Alokasi Budget Unit, mengikuti DRAUK.
 * Dana block grant satu triwulan yang sudah dikonfirmasi GM PMO dibagi ke unit sesuai porsi pagu DRAUK.
 * DRAUK diimpor dari Excel format Tabel Semula-Menjadi. Manager Unit hanya melihat bagian unitnya,
 * lalu menerima alokasinya atau mengembalikannya ke Bendahara. Dana baru bisa dipakai setelah diterima.
 */
import { ref, computed, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import CurrencyInput from '../../components/CurrencyInput.vue';

interface UnitRow {
  budgetId: string;
  docNumber: string;
  businessUnit: { id: string; code: string; name: string };
  pagu: number;
  share: number;
  receivedOther: number;
  room: number;
  used: number;
  proposed: number;
  allocated: number | null;
  allocationId: string | null;
  unitStatus: 'MENUNGGU' | 'DITERIMA' | 'DIKEMBALIKAN' | null;
  unitNote: string | null;
  unitDecidedByName: string | null;
  canDecide: boolean;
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
  isAllocated: boolean;
  returnedCount: number;
  drauk: { available: boolean; totalPagu: number | null; units: UnitRow[] };
}
interface Master {
  businessUnits: { id: string; code: string; name: string }[];
}

const props = defineProps<{ master: Master; openFor?: string }>();
const emit = defineEmits<{ (e: 'allocated', message: string): void }>();

const auth = useAuthStore();
const canAllocate = computed(() => auth.hasPermission('allocation:create'));

const loading = ref(true);
const loadError = ref('');
const sources = ref<Source[]>([]);
const showAll = ref(false);

// Yang belum selesai dibagi tampil dulu. Yang sudah habis bisa dibuka lewat tombol.
const isDone = (s: Source) => s.remaining !== null && s.remaining <= 0 && s.isAllocated && s.returnedCount === 0;
const UNIT_STATUS: Record<string, { label: string; tone: string }> = {
  MENUNGGU: { label: 'Menunggu dicek', tone: 'warn' },
  DITERIMA: { label: 'Diterima', tone: 'ok' },
  DIKEMBALIKAN: { label: 'Dikembalikan', tone: 'bad' },
};

// Manager Unit: terima atau kembalikan alokasi unitnya.
const decideBusy = ref(false);
const returnOpen = ref(false);
const returnTarget = ref<{ source: Source; unit: UnitRow } | null>(null);
const returnNote = ref('');
const returnError = ref('');

async function acceptAllocation(s: Source, u: UnitRow) {
  if (!u.allocationId) return;
  decideBusy.value = true;
  try {
    await api.post(`/budgets/block-grant-allocation/${u.allocationId}/accept`);
    emit('allocated', `Dana ${s.stage} ${s.fiscalYear} untuk ${u.businessUnit.name} sudah diterima. Staff Unit bisa memakainya untuk pengajuan.`);
    await load();
  } catch (err) {
    loadError.value = err instanceof ApiClientError ? err.message : 'Gagal menerima alokasi.';
  } finally {
    decideBusy.value = false;
  }
}
function openReturn(s: Source, u: UnitRow) {
  returnTarget.value = { source: s, unit: u };
  returnNote.value = '';
  returnError.value = '';
  returnOpen.value = true;
}
async function submitReturn() {
  const t = returnTarget.value;
  if (!t?.unit.allocationId) return;
  if (returnNote.value.trim().length < 5) {
    returnError.value = 'Tulis apa yang tidak sesuai, minimal 5 karakter.';
    return;
  }
  decideBusy.value = true;
  try {
    await api.post(`/budgets/block-grant-allocation/${t.unit.allocationId}/return`, { note: returnNote.value.trim() });
    returnOpen.value = false;
    emit('allocated', `Alokasi ${t.unit.businessUnit.name} dikembalikan ke Bendahara.`);
    await load();
  } catch (err) {
    returnError.value = err instanceof ApiClientError ? err.message : 'Gagal mengembalikan alokasi.';
  } finally {
    decideBusy.value = false;
  }
}
const visibleSources = computed(() => (showAll.value ? sources.value : sources.value.filter((s) => !isDone(s))));
const hiddenCount = computed(() => sources.value.length - visibleSources.value.length);
const pct = (s: Source) => (s.amount ? Math.min(100, Math.round(((s.allocated ?? 0) / s.amount) * 100)) : 0);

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

// ---------------- Bagi dana sesuai DRAUK ----------------
const allocOpen = ref(false);
const allocTarget = ref<Source | null>(null);
const allocAmounts = ref<Record<string, number>>({});
const allocNote = ref('');
const allocError = ref('');
const saving = ref(false);

const allocTotal = computed(() => Object.values(allocAmounts.value).reduce((s, v) => s + (Number(v) || 0), 0));
const allocLeft = computed(() => (allocTarget.value?.amount ?? 0) - allocTotal.value);
const overUnits = computed(() =>
  (allocTarget.value?.drauk.units ?? []).filter((u) => (allocAmounts.value[u.budgetId] ?? 0) > u.room)
);
const proposalTotal = computed(() => (allocTarget.value?.drauk.units ?? []).reduce((s, u) => s + u.proposed, 0));

function openAllocate(s: Source) {
  allocTarget.value = s;
  allocAmounts.value = Object.fromEntries(s.drauk.units.map((u) => [u.budgetId, u.allocated ?? u.proposed]));
  allocNote.value = '';
  allocError.value = '';
  allocOpen.value = true;
}
function useProposal() {
  if (!allocTarget.value) return;
  allocAmounts.value = Object.fromEntries(allocTarget.value.drauk.units.map((u) => [u.budgetId, u.proposed]));
}

async function saveAllocation() {
  if (!allocTarget.value) return;
  allocError.value = '';
  if (allocLeft.value < 0) {
    allocError.value = 'Total pembagian melebihi dana block grant. Kurangi dulu.';
    return;
  }
  if (overUnits.value.length) {
    allocError.value = `${overUnits.value.map((u) => u.businessUnit.name).join(', ')} melebihi sisa pagu DRAUK.`;
    return;
  }
  saving.value = true;
  try {
    await api.post('/budgets/block-grant-allocation', {
      blockGrantId: allocTarget.value.id,
      note: allocNote.value.trim() || undefined,
      allocations: allocTarget.value.drauk.units.map((u) => ({ budgetId: u.budgetId, amount: Number(allocAmounts.value[u.budgetId]) || 0 })),
    });
    const code = allocTarget.value.code;
    allocOpen.value = false;
    await load();
    emit('allocated', `Dana ${code} sudah dibagi ke unit sesuai DRAUK. Unit bisa langsung memakainya untuk pengajuan.`);
  } catch (err) {
    allocError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan pembagian.';
  } finally {
    saving.value = false;
  }
}

// ---------------- Impor DRAUK ----------------
interface PreviewUnit {
  businessUnitId: string;
  code: string;
  name: string;
  lineCount: number;
  pagu: number;
  zeroPaguLines: number;
  missingCoaLines: number;
  existingDocNumber: string | null;
  existingInUse: boolean;
}
interface Preview {
  fileName: string | null;
  fiscalYear: number;
  sheetName: string;
  hasUnitColumn: boolean;
  periodReady: boolean;
  totalLines: number;
  totalPagu: number;
  units: PreviewUnit[];
  errors: { rowNumber: number; message: string }[];
  errorCount: number;
}
const importOpen = ref(false);
const importYear = ref(new Date().getFullYear());
const importUnitId = ref('');
const importFile = ref<{ name: string; base64: string } | null>(null);
const preview = ref<Preview | null>(null);
const importError = ref('');
const importBusy = ref(false);

const needsUnit = computed(() => Boolean(preview.value && !preview.value.hasUnitColumn));
const blockedUnits = computed(() => (preview.value?.units ?? []).filter((u) => u.existingInUse));
const canImport = computed(
  () =>
    preview.value &&
    preview.value.errorCount === 0 &&
    preview.value.periodReady &&
    preview.value.units.length > 0 &&
    blockedUnits.value.length === 0
);

function openImport(year?: number) {
  importYear.value = year ?? sources.value[0]?.fiscalYear ?? new Date().getFullYear();
  importUnitId.value = '';
  importFile.value = null;
  preview.value = null;
  importError.value = '';
  importOpen.value = true;
}

function onFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  preview.value = null;
  importError.value = '';
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    importFile.value = { name: f.name, base64: String(reader.result) };
    runPreview();
  };
  reader.readAsDataURL(f);
}

const importBody = () => ({
  fileBase64: importFile.value!.base64,
  fileName: importFile.value!.name,
  fiscalYear: Number(importYear.value),
  businessUnitId: importUnitId.value || undefined,
});

async function runPreview() {
  if (!importFile.value) return;
  importBusy.value = true;
  importError.value = '';
  try {
    const res = await api.post<Preview>('/budgets/drauk/preview', importBody());
    preview.value = res.data ?? null;
  } catch (err) {
    preview.value = null;
    importError.value = err instanceof ApiClientError ? err.message : 'File tidak bisa dibaca.';
  } finally {
    importBusy.value = false;
  }
}

async function runImport() {
  importBusy.value = true;
  importError.value = '';
  try {
    const res = await api.post<{ documents: { docNumber: string }[] }>('/budgets/drauk/import', importBody());
    importOpen.value = false;
    await load();
    emit('allocated', `DRAUK ${importYear.value} tersimpan: ${(res.data?.documents ?? []).map((d) => d.docNumber).join(', ')}.`);
  } catch (err) {
    importError.value = err instanceof ApiClientError ? err.message : 'Gagal mengimpor DRAUK.';
  } finally {
    importBusy.value = false;
  }
}

onMounted(async () => {
  await load();
  const target = props.openFor ? sources.value.find((s) => s.id === props.openFor) : undefined;
  if (target && canAllocate.value) {
    if (target.drauk.available) openAllocate(target);
    else openImport(target.fiscalYear);
  }
});

defineExpose({ reload: load });
</script>

<template>
  <section class="alk-card" aria-label="Alokasi Dana Block Grant">
    <div class="alk-head">
      <div>
        <h2 class="alk-title">Alokasi Dana Block Grant</h2>
        <p class="alk-sub" v-if="canAllocate">
          Dana tiap triwulan dibagi ke unit sesuai porsi pagu di DRAUK. Aplikasi menghitung usulannya, Bendahara memeriksa lalu menyimpan.
        </p>
        <p class="alk-sub" v-else>Bagian dana block grant yang diterima unit, sesuai DRAUK.</p>
      </div>
      <button v-if="canAllocate" type="button" class="pill-btn-soft" @click="openImport()">Impor DRAUK</button>
    </div>

    <AlertBanner v-if="loadError" variant="danger" title="Gagal" :message="loadError" @dismiss="loadError = ''" />
    <div v-if="loading" class="alk-empty">Memuat dana block grant...</div>
    <div v-else-if="sources.length === 0" class="alk-empty">
      Belum ada block grant yang dikonfirmasi GM PMO. Dana bisa dibagi setelah dicocokkan dan dikonfirmasi di menu
      <router-link to="/pengeluaran/block-grant">Dana Block Grant</router-link>.
    </div>

    <div v-else class="alk-list">
      <article v-for="s in visibleSources" :key="s.id" class="alk-item">
        <div class="alk-item-head">
          <div class="alk-id">
            <div class="mono-code">{{ s.code }}</div>
            <div class="cell-sub">{{ s.stage }} {{ s.fiscalYear }}</div>
          </div>
          <div v-if="s.amount !== null" class="alk-figures">
            <div><span class="cell-sub">Dana</span><strong>{{ formatRupiah(s.amount) }}</strong></div>
            <div><span class="cell-sub">Sudah dibagi</span><strong>{{ formatRupiah(s.allocated ?? 0) }}</strong></div>
            <div>
              <span class="cell-sub">Belum dibagi</span>
              <strong :class="{ 'text-done': s.remaining === 0 }">{{ formatRupiah(s.remaining ?? 0) }}</strong>
            </div>
          </div>
          <template v-if="canAllocate">
            <button v-if="!s.drauk.available" type="button" class="pill-btn-soft" @click="openImport(s.fiscalYear)">
              Impor DRAUK {{ s.fiscalYear }}
            </button>
            <button v-else type="button" :class="s.isAllocated ? 'pill-btn-soft' : 'pill-btn-navy'" @click="openAllocate(s)">
              {{ s.isAllocated ? 'Ubah Pembagian' : 'Bagi Sesuai DRAUK' }}
            </button>
          </template>
        </div>
        <div v-if="s.amount !== null && s.drauk.available" class="alk-bar" :title="`${pct(s)}% sudah dibagi`">
          <span :style="{ width: `${pct(s)}%` }"></span>
        </div>

        <p v-if="canAllocate && s.returnedCount > 0" class="alk-warn">
          {{ s.returnedCount }} unit mengembalikan alokasinya. Baca catatannya di tabel, lalu ubah pembagian dan simpan ulang.
        </p>
        <p v-if="!s.drauk.available" class="alk-warn">
          DRAUK {{ s.fiscalYear }} belum diimpor, jadi dana ini belum bisa dibagi ke unit.
        </p>
        <table v-else-if="s.drauk.units.length" class="clean-table compact">
          <thead>
            <tr>
              <th>Unit</th>
              <th class="col-num">Pagu DRAUK {{ s.fiscalYear }}</th>
              <th class="col-num">Porsi</th>
              <th class="col-num">Diterima dari triwulan lain</th>
              <th class="col-num">Bagian {{ s.stage }}</th>
              <th class="col-num">Terpakai</th>
              <th>Cek Manager Unit</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in s.drauk.units" :key="u.budgetId">
              <td>
                {{ u.businessUnit.name }}
                <div class="cell-sub">{{ u.docNumber }}</div>
              </td>
              <td class="col-num">{{ formatRupiah(u.pagu) }}</td>
              <td class="col-num">{{ u.share.toLocaleString('id-ID') }}%</td>
              <td class="col-num">{{ formatRupiah(u.receivedOther) }}</td>
              <td class="col-num">
                <strong v-if="u.allocated !== null">{{ formatRupiah(u.allocated) }}</strong>
                <span v-else class="cell-sub">Usulan {{ formatRupiah(u.proposed) }}</span>
              </td>
              <td class="col-num">{{ formatRupiah(u.used) }}</td>
              <td class="alk-check">
                <template v-if="u.unitStatus && u.allocated">
                  <span class="tag" :class="`tone-${UNIT_STATUS[u.unitStatus].tone}`">{{ UNIT_STATUS[u.unitStatus].label }}</span>
                  <div v-if="u.unitNote" class="cell-sub">"{{ u.unitNote }}"<template v-if="u.unitDecidedByName"> · {{ u.unitDecidedByName }}</template></div>
                  <div v-if="u.canDecide" class="alk-actions">
                    <button type="button" class="pill-btn-soft small" :disabled="decideBusy" @click="openReturn(s, u)">Kembalikan</button>
                    <button type="button" class="pill-btn-navy small" :disabled="decideBusy" @click="acceptAllocation(s, u)">Terima</button>
                  </div>
                </template>
                <span v-else class="cell-sub">Belum dibagi</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="cell-sub alk-none">Belum ada DRAUK untuk unit Anda di tahun ini.</p>
      </article>

      <button v-if="hiddenCount > 0 || showAll" type="button" class="alk-toggle" @click="showAll = !showAll">
        {{ showAll ? 'Sembunyikan yang sudah selesai dibagi' : `Tampilkan ${hiddenCount} block grant yang sudah selesai dibagi` }}
      </button>
    </div>

    <!-- Modal: Manager Unit mengembalikan alokasi -->
    <ModalDialog :open="returnOpen" title="Kembalikan Alokasi ke Bendahara" maxWidth="520px" @close="returnOpen = false">
      <form v-if="returnTarget" class="modal-body" @submit.prevent="submitReturn">
        <AlertBanner v-if="returnError" variant="danger" title="Belum bisa dikirim" :message="returnError" @dismiss="returnError = ''" />
        <p class="hint-text">
          Dana {{ returnTarget.source.stage }} {{ returnTarget.source.fiscalYear }} untuk {{ returnTarget.unit.businessUnit.name }}:
          <strong>{{ formatRupiah(returnTarget.unit.allocated ?? 0) }}</strong>. Bendahara akan mengubah pembagian sesuai catatan Anda.
        </p>
        <label class="form-label" for="alk-return-note">Apa yang tidak sesuai</label>
        <textarea id="alk-return-note" v-model="returnNote" class="form-input alk-notes" rows="3" maxlength="1000" />
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="decideBusy" @click="returnOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="decideBusy">Kembalikan</button>
        </div>
      </form>
    </ModalDialog>

    <!-- Modal: bagi dana sesuai DRAUK -->
    <ModalDialog :open="allocOpen" :title="`Bagi Dana ${allocTarget?.code ?? ''} Sesuai DRAUK`" maxWidth="880px" @close="allocOpen = false">
      <form v-if="allocTarget" class="modal-body" @submit.prevent="saveAllocation">
        <AlertBanner v-if="allocError" variant="danger" title="Belum bisa disimpan" :message="allocError" @dismiss="allocError = ''" />
        <p class="hint-text">
          Usulan dihitung dari porsi pagu tiap unit di DRAUK {{ allocTarget.fiscalYear }}, dibatasi sisa pagu yang belum diterima unit.
          Ubah nominal kalau perlu.
        </p>
        <table class="clean-table compact">
          <thead>
            <tr>
              <th>Unit</th>
              <th class="col-num">Porsi DRAUK</th>
              <th class="col-num">Sisa pagu</th>
              <th class="col-num">Usulan</th>
              <th class="col-num alk-input-col">Dibagi</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in allocTarget.drauk.units" :key="u.budgetId">
              <td>{{ u.businessUnit.name }}</td>
              <td class="col-num">{{ u.share.toLocaleString('id-ID') }}%</td>
              <td class="col-num">{{ formatRupiah(u.room) }}</td>
              <td class="col-num">{{ formatRupiah(u.proposed) }}</td>
              <td class="col-num">
                <CurrencyInput v-model="allocAmounts[u.budgetId]" :min="0" />
                <div v-if="(allocAmounts[u.budgetId] ?? 0) > u.room" class="alk-over-text">Melebihi sisa pagu</div>
              </td>
            </tr>
          </tbody>
        </table>
        <button type="button" class="link-btn" @click="useProposal">Kembalikan ke usulan DRAUK</button>

        <div class="alk-summary" :class="{ over: allocLeft < 0 }">
          <div><span class="cell-sub">Dana {{ allocTarget.stage }}</span><strong>{{ formatRupiah(allocTarget.amount ?? 0) }}</strong></div>
          <div><span class="cell-sub">Total dibagi</span><strong>{{ formatRupiah(allocTotal) }}</strong></div>
          <div><span class="cell-sub">Belum dibagi</span><strong>{{ formatRupiah(allocLeft) }}</strong></div>
        </div>
        <p v-if="proposalTotal < (allocTarget.amount ?? 0)" class="hint-text">
          Pagu DRAUK yang tersisa hanya {{ formatRupiah(proposalTotal) }}, jadi sebagian dana belum bisa dibagi.
          Tambah pagu lewat revisi DRAUK kalau dana ini memang untuk unit.
        </p>

        <div class="field">
          <label class="form-label" for="alk-note">Catatan (opsional)</label>
          <textarea id="alk-note" v-model="allocNote" class="form-input alk-notes" rows="2" maxlength="1000" />
        </div>
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="saving" @click="allocOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="saving || allocLeft < 0 || overUnits.length > 0">
            {{ saving ? 'Menyimpan...' : 'Simpan Pembagian' }}
          </button>
        </div>
      </form>
    </ModalDialog>

    <!-- Modal: impor DRAUK -->
    <ModalDialog :open="importOpen" title="Impor DRAUK" maxWidth="820px" @close="importOpen = false">
      <div class="modal-body">
        <AlertBanner v-if="importError" variant="danger" title="Gagal" :message="importError" @dismiss="importError = ''" />
        <p class="hint-text">
          Pakai file Excel DRAUK format Tabel Semula-Menjadi. Pagu tiap pos dihitung dari volume dikali harga satuan.
          Kalau file berisi beberapa unit, unit dibaca dari kolom PMO.
        </p>
        <div class="form-row-2">
          <div class="field">
            <label class="form-label" for="drauk-year">Tahun Anggaran</label>
            <input id="drauk-year" v-model.number="importYear" class="form-input" type="number" min="2020" max="2100" @change="runPreview" />
          </div>
          <div class="field">
            <label class="form-label" for="drauk-file">File DRAUK (.xlsx)</label>
            <input id="drauk-file" class="form-input file-input" type="file" accept=".xlsx" @change="onFile" />
          </div>
        </div>
        <div v-if="needsUnit" class="field">
          <label class="form-label" for="drauk-unit">Unit untuk file ini</label>
          <select id="drauk-unit" v-model="importUnitId" class="form-input" @change="runPreview">
            <option value="" disabled>Pilih unit</option>
            <option v-for="u in master.businessUnits" :key="u.id" :value="u.id">{{ u.name }}</option>
          </select>
          <span class="cell-sub">File ini tidak punya kolom unit, jadi semua posnya masuk ke unit yang dipilih.</span>
        </div>

        <div v-if="importBusy" class="cell-sub">Membaca file...</div>
        <template v-if="preview && !importBusy">
          <div class="cell-sub">Sheet {{ preview.sheetName }} · {{ preview.totalLines }} pos · total pagu {{ formatRupiah(preview.totalPagu) }}</div>
          <table v-if="preview.units.length" class="clean-table compact">
            <thead>
              <tr>
                <th>Unit</th>
                <th class="col-num">Pos</th>
                <th class="col-num">Pagu</th>
                <th>Perlu dicek</th>
                <th>Dokumen</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in preview.units" :key="u.businessUnitId">
                <td>{{ u.name }}</td>
                <td class="col-num">{{ u.lineCount }}</td>
                <td class="col-num">{{ formatRupiah(u.pagu) }}</td>
                <td>
                  <span v-if="u.zeroPaguLines" class="warn-text">{{ u.zeroPaguLines }} pos tanpa harga</span>
                  <span v-if="u.zeroPaguLines && u.missingCoaLines"> · </span>
                  <span v-if="u.missingCoaLines" class="warn-text">{{ u.missingCoaLines }} pos tanpa COA</span>
                  <span v-if="!u.zeroPaguLines && !u.missingCoaLines" class="cell-sub">Lengkap</span>
                </td>
                <td>
                  <span v-if="u.existingInUse" class="warn-text">Sudah dipakai, ubah lewat Revisi</span>
                  <span v-else-if="u.existingDocNumber" class="cell-sub">Mengganti {{ u.existingDocNumber }}</span>
                  <span v-else class="cell-sub">Baru</span>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="!preview.periodReady" class="alk-over-text">Tahun buku FY-{{ preview.fiscalYear }} belum ada atau sudah ditutup.</p>
          <div v-if="preview.errorCount" class="alk-errors">
            <strong>{{ preview.errorCount }} baris belum bisa dibaca</strong>
            <ul>
              <li v-for="e in preview.errors.slice(0, 8)" :key="e.rowNumber">Baris {{ e.rowNumber }}: {{ e.message }}</li>
            </ul>
          </div>
        </template>

        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="importBusy" @click="importOpen = false">Batal</button>
          <button type="button" class="pill-btn-navy" :disabled="importBusy || !canImport" @click="runImport">Impor DRAUK</button>
        </div>
      </div>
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
.alk-sub { margin: 2px 0 0; font-size: 13px; color: #6b7280; max-width: 680px; line-height: 1.45; }
.alk-empty { padding: 14px 0; font-size: 13.5px; color: #6b7280; }
.alk-empty a { color: #034693; font-weight: 500; }
.alk-list { display: flex; flex-direction: column; gap: 12px; }
.alk-item { border: 1px solid #eef0f3; border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.alk-item-head { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
.alk-id { min-width: 150px; }
.alk-figures { display: flex; gap: 28px; flex: 1; flex-wrap: wrap; }
.alk-figures > div, .alk-summary > div { display: flex; flex-direction: column; gap: 2px; }
.alk-figures strong, .alk-summary strong { font-size: 14px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.text-done { color: #059669 !important; }
.alk-bar { height: 6px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
.alk-bar span { display: block; height: 100%; background: #034693; border-radius: 999px; transition: width 200ms ease; }
.alk-none { margin: 0; }
.alk-warn { margin: 0; padding: 10px 12px; border-radius: 8px; background: #fffbeb; color: #92400e; font-size: 13px; }
.alk-toggle { align-self: flex-start; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }

.clean-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.clean-table th { text-align: left; font-weight: 500; color: #6b7280; font-size: 12px; padding: 8px 10px; border-bottom: 1px solid #eef0f3; background: #fafbfc; }
.clean-table td { padding: 9px 10px; border-bottom: 1px solid #f3f4f6; color: #111827; vertical-align: middle; }
.clean-table .col-num { text-align: right; font-variant-numeric: tabular-nums; }
.alk-input-col { width: 200px; }
.mono-code { font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 500; color: #034693; }
.cell-sub { font-size: 12px; color: #6b7280; }
.warn-text { font-size: 12px; color: #b45309; }
.hint-text { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }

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
.file-input { padding: 6px 10px; }
.alk-notes { height: auto; padding: 8px 10px; resize: vertical; font-family: inherit; }
.alk-check { min-width: 170px; }
.alk-actions { display: flex; gap: 6px; margin-top: 6px; }
.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tone-warn { background: #fef3c7; color: #92400e; }
.tone-ok { background: #d1fae5; color: #065f46; }
.tone-bad { background: #fee2e2; color: #991b1b; }
.pill-btn-navy.small, .pill-btn-soft.small { height: 30px; padding: 0 12px; font-size: 12.5px; }
.link-btn { align-self: flex-start; background: none; border: none; color: #034693; font-size: 13px; font-weight: 500; cursor: pointer; padding: 0; }
.alk-summary { display: flex; gap: 28px; flex-wrap: wrap; padding: 12px 14px; border-radius: 10px; background: #f3f6fb; }
.alk-summary.over { background: #fef2f2; }
.alk-summary.over > div:last-child strong { color: #b91c1c; }
.alk-over-text { margin: 2px 0 0; font-size: 12px; color: #b91c1c; }
.alk-errors { padding: 10px 12px; border-radius: 8px; background: #fef2f2; font-size: 13px; color: #991b1b; }
.alk-errors ul { margin: 6px 0 0; padding-left: 18px; }

.pill-btn-navy,
.pill-btn-soft { height: 36px; border-radius: 8px; font-size: 13.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.pill-btn-navy { padding: 0 16px; border: 1px solid #034693; background: #034693; color: #ffffff; }
.pill-btn-navy:hover:not(:disabled) { background: #023470; }
.pill-btn-soft { padding: 0 14px; border: 1px solid #e5e7eb; background: #ffffff; color: #111827; }
.pill-btn-soft:hover:not(:disabled) { background: #f3f4f6; }
.pill-btn-navy:disabled,
.pill-btn-soft:disabled { opacity: 0.55; cursor: not-allowed; }

@media (max-width: 760px) {
  .form-row-2 { grid-template-columns: 1fr; }
}
</style>
