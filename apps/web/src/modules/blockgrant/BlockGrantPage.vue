<script setup lang="ts">
/**
 * Menu Dana Block Grant (FIN-22, FIN-23, FIN-24).
 * Dana UT turun per triwulan: Bendahara mencatat, mencocokkan dengan mutasi rekening koran, lalu GM PMO mengonfirmasi.
 * Setelah dikonfirmasi, dana dibagi ke unit sesuai pagu DRAUK.
 * Halaman ini merangkum perjalanan dana per triwulan; antrean kerjanya ada di BlockGrantReconciliationPanel.
 * Rekening koran tetap diupload di Rekonsiliasi Bulanan, satu kali per bulan, dan dipakai keduanya.
 */
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import AlertBanner from '../../components/AlertBanner.vue';
import BlockGrantReconciliationPanel from './BlockGrantReconciliationPanel.vue';
import type { QueueItem } from './BlockGrantReconciliationPanel.vue';
import { formatRupiah, formatRupiahCompact, formatDate } from '../../utils/format';

type BankAccount = { id: string; code: string; bankName: string; accountNumberMasked: string; domain?: string };
type AllocGrant = {
  id: string;
  code: string;
  stage: string;
  fiscalYear: number;
  amount: number | null;
  allocated: number | null;
  remaining: number | null;
  allocatable: number | null;
};

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();

const loading = ref(true);
const errorMsg = ref('');
const account = ref<BankAccount | null>(null);
const uploadedNotice = ref(typeof route.query.uploaded === 'string' ? route.query.uploaded : '');

const canUpload = computed(() => auth.hasPermission('reconciliation:manage'));
const canAllocate = computed(() => auth.hasPermission('allocation:create'));
const accountLabel = computed(() => (account.value ? `${account.value.bankName} (${account.value.accountNumberMasked})` : ''));

async function loadAccount() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<BankAccount[]>('/reconciliation/bank-accounts');
    account.value = (res.data ?? []).find((a) => a.domain === 'PENGELUARAN') ?? null;
    if (!account.value) errorMsg.value = 'Rekening pengeluaran belum tersedia. Hubungi admin untuk menambahkannya.';
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat rekening. Coba lagi beberapa saat.';
  } finally {
    loading.value = false;
  }
}

// ---------- Data ----------
const grants = ref<QueueItem[]>([]);
const allocById = ref<Record<string, AllocGrant>>({});
const hasAllocData = ref(false);

async function loadAllocation() {
  if (!auth.hasPermission('allocation:view')) return;
  try {
    const res = await api.get<AllocGrant[]>('/budgets/block-grant-allocation');
    allocById.value = Object.fromEntries((res.data ?? []).map((g) => [g.id, g]));
    hasAllocData.value = (res.data ?? []).some((g) => g.amount !== null);
  } catch {
    allocById.value = {};
    hasAllocData.value = false;
  }
}

// ---------- Tahun anggaran ----------
const years = computed(() => [...new Set(grants.value.map((g) => g.fiscalYear))].sort((a, b) => b - a));
const pickedYear = ref<number | null>(null);
const year = computed(() => pickedYear.value ?? years.value[0] ?? new Date().getFullYear());
const yearGrants = computed(() => grants.value.filter((g) => g.fiscalYear === year.value));

const cents = (n: number | null | undefined) => Math.round((n ?? 0) * 100);
const sum = (xs: (number | null | undefined)[]) => xs.reduce<number>((t, x) => t + cents(x), 0) / 100;

const approved = computed(() => yearGrants.value.filter((g) => g.status === 'DISETUJUI'));
const inProcess = computed(() => yearGrants.value.filter((g) => g.status !== 'DISETUJUI'));
const approvedTotal = computed(() => sum(approved.value.map((g) => g.amount)));
const inProcessTotal = computed(() => sum(inProcess.value.map((g) => g.amount)));

function alloc(g: QueueItem) {
  const a = allocById.value[g.id];
  const allocated = a?.allocated ?? 0;
  const allocatable = a?.allocatable ?? 0;
  const remaining = a?.remaining ?? 0;
  return { allocated, allocatable, stuck: Math.max(0, remaining - allocatable), pct: g.amount > 0 ? Math.min(100, (allocated / g.amount) * 100) : 0 };
}
const allocatedTotal = computed(() => sum(approved.value.map((g) => alloc(g).allocated)));
const readyTotal = computed(() => sum(approved.value.map((g) => alloc(g).allocatable)));
const stuckTotal = computed(() => sum(approved.value.map((g) => alloc(g).stuck)));
const allocatedPct = computed(() => (approvedTotal.value > 0 ? Math.round((allocatedTotal.value / approvedTotal.value) * 100) : 0));
const readyCount = computed(() => approved.value.filter((g) => alloc(g).allocatable > 0).length);

// ---------- Papan triwulan ----------
const STATUS: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: 'Draft', tone: 'muted' },
  MENUNGGU_REKONSILIASI: { label: 'Perlu dicocokkan', tone: 'warn' },
  BELUM_SESUAI: { label: 'Belum sesuai', tone: 'bad' },
  SESUAI: { label: 'Cocok, belum dikirim', tone: 'info' },
  MENUNGGU_APPROVAL_GM: { label: 'Menunggu GM PMO', tone: 'info' },
  DISETUJUI: { label: 'Dikonfirmasi', tone: 'ok' },
};
const statusOf = (s: string) => STATUS[s] ?? { label: s, tone: 'muted' };

function quarterOf(stage: string): number {
  const m = /(?:triwulan|tw|q)\s*([1-4])\b/i.exec(stage) ?? /\b([1-4])\b/.exec(stage);
  return m ? Number(m[1]) : 0;
}
const lanes = computed(() => {
  const base = [1, 2, 3, 4].map((q) => ({ key: q, label: `Triwulan ${q}`, items: [] as QueueItem[] }));
  const other = { key: 0, label: 'Lainnya', items: [] as QueueItem[] };
  for (const g of yearGrants.value) {
    const q = quarterOf(g.stage);
    (q ? base[q - 1] : other).items.push(g);
  }
  for (const l of [...base, other]) l.items.sort((a, b) => a.receivedDate.localeCompare(b.receivedDate));
  return other.items.length ? [...base, other] : base;
});
const laneTotal = (items: QueueItem[]) => sum(items.map((g) => g.amount));
// Triwulan yang berisi dana dapat ruang lebih lebar, yang kosong cukup sempit.
const laneColumns = computed(() => lanes.value.map((l) => (l.items.length ? 'minmax(220px, 2fr)' : 'minmax(110px, 1fr)')).join(' '));

// ---------- Linimasa ----------
type Event = { key: string; at: string; tone: string; icon: 'in' | 'send' | 'ok'; text: string; who: string | null };
const events = computed<Event[]>(() => {
  const out: Event[] = [];
  for (const g of grants.value) {
    out.push({ key: `${g.id}-in`, at: g.receivedDate, tone: 'info', icon: 'in', text: `${g.code} ${g.stage} masuk ${formatRupiah(g.amount)}`, who: null });
    if (g.approvalRequestedAt) {
      out.push({ key: `${g.id}-send`, at: g.approvalRequestedAt, tone: 'warn', icon: 'send', text: `${g.code} dicocokkan dan dikirim ke GM PMO`, who: g.reconciledByName });
    }
    if (g.approvedAt) {
      out.push({ key: `${g.id}-ok`, at: g.approvedAt, tone: 'ok', icon: 'ok', text: `${g.code} dikonfirmasi`, who: g.approvedByName });
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 6);
});

// ---------- Aksi ----------
function goAllocate(id: string) {
  router.push({ path: '/budgets/alokasi', query: { allocate: id } });
}
/** Rekening koran diunggah untuk satu block grant: file itu dikaitkan ke block grant tersebut. */
function goUpload(blockGrantId: string) {
  router.push({ path: '/reconciliation', query: { upload: '1', from: 'block-grant', blockGrant: blockGrantId } });
}
function dismissUploaded() {
  uploadedNotice.value = '';
  router.replace({ path: route.path });
}
function onLoaded(rows: QueueItem[]) {
  grants.value = rows;
}

onMounted(() => {
  loadAccount();
  loadAllocation();
});
</script>

<template>
  <div class="bg-page dx-fade-in">
    <div class="bg-top-bar">
      <div>
        <h1 class="bg-title">Dana Block Grant</h1>
        <p class="bg-subtitle">
          Dana dari UT yang turun tiap triwulan. Catat saat dana masuk, cocokkan dengan rekening koran, kirim ke GM PMO, lalu
          bagi ke unit sesuai DRAUK.
        </p>
      </div>
      <div class="bg-top-actions">
        <label v-if="years.length > 1" class="year-pick">
          <span>TA</span>
          <select :value="year" @change="pickedYear = Number(($event.target as HTMLSelectElement).value)">
            <option v-for="y in years" :key="y" :value="y">{{ y }}</option>
          </select>
        </label>
        <!-- Rekening koran diunggah per block grant, dari tombol Unggah Mutasi di barisnya. -->
      </div>
    </div>

    <AlertBanner
      v-if="uploadedNotice"
      variant="success"
      title="Rekening koran sudah diupload"
      :message="`${uploadedNotice} tersimpan. Sekarang klik Cocokkan pada block grant tersebut.`"
      @dismiss="dismissUploaded"
    />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />

    <!-- KPI -->
    <section class="kpi-metric-row dx-stagger" aria-label="Ringkasan dana block grant">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">Dana dikonfirmasi TA {{ year }}</span>
          <span class="kpi-icon-box" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10h18M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18M12 3l9 5H3z" /></svg>
          </span>
        </div>
        <strong class="kpi-value" :title="formatRupiah(approvedTotal)">{{ formatRupiahCompact(approvedTotal) }}</strong>
        <span class="kpi-foot">
          {{ approved.length }} block grant<template v-if="inProcess.length"> · <strong>{{ formatRupiah(inProcessTotal) }}</strong> masih diproses</template>
        </span>
      </article>

      <template v-if="hasAllocData">
        <article class="dropx-kpi-card kpi-grad-emerald">
          <div class="kpi-top-row">
            <span class="kpi-label">Sudah dibagi ke unit</span>
            <span class="kpi-icon-box" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v6M12 8l-6 5M12 8l6 5M4 13h4v8H4zM10 13h4v8h-4zM16 13h4v8h-4z" /></svg>
            </span>
          </div>
          <strong class="kpi-value" :title="formatRupiah(allocatedTotal)">{{ formatRupiahCompact(allocatedTotal) }}</strong>
          <div class="kpi-bar" aria-hidden="true"><span :style="{ width: `${allocatedPct}%` }"></span></div>
          <span class="kpi-foot">{{ allocatedPct }}% dari dana yang dikonfirmasi</span>
        </article>

        <article class="dropx-kpi-card kpi-grad-ocean">
          <div class="kpi-top-row">
            <span class="kpi-label">Siap dibagi</span>
            <span class="kpi-icon-box" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
            </span>
          </div>
          <strong class="kpi-value" :title="formatRupiah(readyTotal)">{{ formatRupiahCompact(readyTotal) }}</strong>
          <span class="kpi-foot">{{ readyCount ? `${readyCount} block grant masih punya ruang pagu` : 'Tidak ada yang menunggu dibagi' }}</span>
        </article>

        <article class="dropx-kpi-card" :class="stuckTotal > 0 ? 'kpi-grad-amber' : 'kpi-grad-slate'">
          <div class="kpi-top-row">
            <span class="kpi-label">Di luar pagu DRAUK</span>
            <span class="kpi-icon-box" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /></svg>
            </span>
          </div>
          <strong class="kpi-value" :title="formatRupiah(stuckTotal)">{{ formatRupiahCompact(stuckTotal) }}</strong>
          <span class="kpi-foot">{{ stuckTotal > 0 ? 'Pagu semua unit sudah penuh. Bisa dibagi setelah DRAUK direvisi.' : 'Semua dana masih muat di pagu unit' }}</span>
        </article>
      </template>
    </section>

    <!-- Papan triwulan + linimasa -->
    <div class="bg-main">
      <section class="dx-card" aria-label="Perjalanan dana per triwulan">
        <div class="dx-card-head">
          <h2 class="dx-card-title">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2" /><path d="M3 9h18M8 2v4M16 2v4" /></svg>
            Perjalanan dana TA {{ year }}
          </h2>
        </div>
        <p class="dx-card-sub">Tiap triwulan: dana masuk, dikonfirmasi GM PMO, lalu dibagi ke unit.</p>
        <div class="dx-card-body">
          <div class="lanes" :style="{ gridTemplateColumns: laneColumns }">
            <div v-for="lane in lanes" :key="lane.key" class="lane" :class="{ empty: !lane.items.length }">
              <div class="lane-head">
                <span class="lane-name">{{ lane.label }}</span>
                <span v-if="lane.items.length" class="lane-sum">{{ formatRupiah(laneTotal(lane.items)) }}</span>
              </div>
              <div v-if="!lane.items.length" class="lane-empty">Belum ada dana masuk</div>
              <article v-for="g in lane.items" :key="g.id" class="grant" :class="`tone-${statusOf(g.status).tone}`">
                <div class="grant-top">
                  <span class="grant-code">{{ g.code }}</span>
                  <span class="grant-status"><i></i>{{ statusOf(g.status).label }}</span>
                </div>
                <div class="grant-amt">{{ formatRupiah(g.amount) }}</div>
                <div class="grant-date">Diterima {{ formatDate(g.receivedDate) }}</div>

                <template v-if="g.status === 'DISETUJUI' && hasAllocData">
                  <div class="grant-bar" :title="`${Math.round(alloc(g).pct)}% sudah dibagi`"><span :style="{ width: `${alloc(g).pct}%` }"></span></div>
                  <div class="grant-alloc">
                    <span>Dibagi {{ formatRupiah(alloc(g).allocated) }}</span>
                    <span v-if="alloc(g).pct >= 100" class="grant-done">Tuntas</span>
                  </div>
                  <div v-if="alloc(g).stuck > 0" class="grant-stuck">{{ formatRupiah(alloc(g).stuck) }} di luar pagu</div>
                  <button v-if="canAllocate && alloc(g).allocatable > 0" type="button" class="grant-btn" @click="goAllocate(g.id)">
                    Bagi {{ formatRupiah(alloc(g).allocatable) }}
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
                  </button>
                </template>
              </article>
            </div>
          </div>
        </div>
      </section>

      <section class="dx-card" aria-label="Aktivitas terakhir">
        <div class="dx-card-head">
          <h2 class="dx-card-title">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
            Aktivitas terakhir
          </h2>
        </div>
        <div class="dx-card-body">
          <p v-if="!events.length" class="tl-empty">Belum ada aktivitas.</p>
          <ol v-else class="dx-timeline">
            <li v-for="e in events" :key="e.key" class="dx-tl-item">
              <span class="dx-tl-icon" :class="`tone-${e.tone}`" aria-hidden="true">
                <svg v-if="e.icon === 'in'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7 7 7-7" /></svg>
                <svg v-else-if="e.icon === 'send'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4z" /></svg>
                <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10" /></svg>
              </span>
              <div>
                <p class="dx-tl-text">{{ e.text }}</p>
                <p class="dx-tl-time">{{ formatDate(e.at) }}<template v-if="e.who"> · {{ e.who }}</template></p>
              </div>
            </li>
          </ol>
        </div>
      </section>
    </div>

    <div v-if="loading" class="dx-card" aria-busy="true" aria-label="Memuat rekening">
      <div class="dx-skel-table">
        <div v-for="i in 4" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div>
      </div>
    </div>
    <BlockGrantReconciliationPanel
      v-else-if="account"
      :bank-account-id="account.id"
      :account-label="accountLabel"
      :can-upload="canUpload"
      @upload="goUpload"
      @loaded="onLoaded"
      @changed="loadAllocation"
    />
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.bg-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; padding-bottom: 28px; }
.bg-top-bar { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.bg-top-bar > div:first-child { flex: 1; min-width: 240px; }
.bg-top-actions { display: flex; align-items: center; gap: 10px; }
.bg-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.bg-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 680px; }
.pill-btn-soft { height: 36px; padding: 0 14px; border-radius: 8px; border: 1px solid #e5e7eb; background: #fff; color: #111827; font-size: 13.5px; font-weight: 500; cursor: pointer; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.pill-btn-soft:hover { background: #f3f4f6; }
.year-pick { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 4px 0 12px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff; font-size: 12.5px; color: #6b7280; }
.year-pick select { border: 0; background: transparent; font-size: 13.5px; font-weight: 600; color: #111827; cursor: pointer; }

/* KPI tambahan */
.kpi-grad-slate { background: linear-gradient(135deg, #64748b 0%, #475569 100%); }
.kpi-bar { position: relative; z-index: 1; height: 5px; margin-top: 8px; border-radius: 999px; background: rgba(255, 255, 255, 0.25); overflow: hidden; }
.kpi-bar span { display: block; height: 100%; border-radius: 999px; background: #fff; transition: width 0.8s ease-out; }

/* Papan + linimasa */
.bg-main { display: grid; grid-template-columns: minmax(0, 2.4fr) minmax(260px, 1fr); gap: 16px; align-items: start; }
.lanes { display: grid; gap: 12px; align-items: stretch; overflow-x: auto; }
.lane { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 12px; background: linear-gradient(180deg, #f6f8fc 0%, #fafbfd 100%); min-height: 150px; }
.lane.empty { background: repeating-linear-gradient(135deg, #fafafa 0 8px, #f5f6f8 8px 16px); }
.lane.empty .lane-empty { text-align: center; line-height: 1.4; }
.lane-head { display: flex; flex-direction: column; gap: 1px; padding: 2px 4px 4px; }
.lane-name { font-size: 12px; font-weight: 600; color: #374151; text-transform: uppercase; letter-spacing: 0.04em; }
.lane-sum { font-size: 11.5px; font-weight: 600; color: #034693; font-variant-numeric: tabular-nums; }
.lane-empty { margin: auto; font-size: 12px; color: #9ca3af; }

.grant { --tone: #6b7280; --tone-bg: #f3f4f6; position: relative; display: flex; flex-direction: column; gap: 2px; padding: 12px 12px 12px 14px; border-radius: 10px; background: #fff; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06), 0 4px 12px -6px rgba(16, 24, 40, 0.12); transition: transform 0.15s, box-shadow 0.15s; }
.grant::before { content: ''; position: absolute; left: 0; top: 10px; bottom: 10px; width: 3px; border-radius: 0 3px 3px 0; background: var(--tone); }
.grant:hover { transform: translateY(-1px); box-shadow: 0 2px 4px rgba(16, 24, 40, 0.06), 0 10px 20px -10px rgba(16, 24, 40, 0.2); }
.grant.tone-ok { --tone: #10b981; --tone-bg: #ecfdf5; }
.grant.tone-warn { --tone: #f59e0b; --tone-bg: #fffbeb; }
.grant.tone-bad { --tone: #ef4444; --tone-bg: #fef2f2; }
.grant.tone-info { --tone: #0ea5e9; --tone-bg: #f0f9ff; }
.grant-top { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 6px; }
.grant-code { white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; font-weight: 600; color: #034693; }
.grant-status { display: inline-flex; align-items: center; gap: 5px; padding: 2px 7px; border-radius: 999px; background: var(--tone-bg); color: var(--tone); font-size: 10.5px; font-weight: 600; white-space: nowrap; }
.grant-status i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.grant-amt { margin-top: 6px; font-size: 16px; font-weight: 700; color: #111827; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.grant-date { font-size: 11.5px; color: #6b7280; }
.grant-bar { margin-top: 10px; height: 6px; border-radius: 999px; background: #eef2f7; overflow: hidden; }
.grant-bar span { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #22c55e, #10b981); transition: width 0.8s ease-out; }
.grant-alloc { display: flex; align-items: center; justify-content: space-between; margin-top: 5px; font-size: 11.5px; color: #4b5563; font-variant-numeric: tabular-nums; }
.grant-done { font-weight: 600; color: #059669; }
.grant-stuck { margin-top: 3px; font-size: 11.5px; font-weight: 500; color: #b45309; }
.grant-btn { align-self: flex-start; display: inline-flex; align-items: center; gap: 5px; margin-top: 8px; height: 28px; padding: 0 10px; border: 0; border-radius: 7px; background: #034693; color: #fff; font-size: 12px; font-weight: 500; cursor: pointer; }
.grant-btn:hover { background: #023470; }

.tl-empty { margin: 0; font-size: 12.5px; color: #9ca3af; }

@media (max-width: 1180px) {
  .bg-main { grid-template-columns: 1fr; }
}
@media (max-width: 860px) {
  .lanes { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
}
@media (max-width: 520px) {
  .lanes { grid-template-columns: 1fr !important; }
}
</style>
