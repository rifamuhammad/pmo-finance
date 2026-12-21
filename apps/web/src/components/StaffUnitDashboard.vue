<script setup lang="ts">
/**
 * FIN-73 (CR-15) Ringkasan Pencatatan untuk Staf Unit: halaman pertama saat login.
 * Ringkasan bulan ini (jumlah dan nominal unit sendiri), satu tabel tindakan dengan filter kelompok,
 * dan kwitansi terbit terbaru. Tautan hanya membuka menu, tanpa filter atau id di URL.
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiFetch } from '../services/api';
import { formatRupiah } from '../utils/format';
import DxIcon from './DxIcon.vue';

type Tone = 'bad' | 'warn' | 'info';
type Category = 'BUKU_HARIAN' | 'INVOICE' | 'REKON';
interface Row {
  key: string;
  id: string;
  category: Category;
  type: string;
  label: string;
  tone: Tone;
  docNumber: string;
  party: string;
  note: string;
  date: string;
}
interface StaffDashboard {
  unit: { code: string; name: string } | null;
  today: string;
  month: string;
  counts: { total: number; action: number; urgent: number; byCategory: Record<Category, { total: number; action: number }> };
  rows: Row[];
  summary: { items: Array<{ key: string; label: string; count: number; amount: string }>; totalCount: number; totalAmount: string; adhocCount: number };
  recentKwitansi: Array<{ paymentId: string; kwitansiNumber: string; receiptNumber: string; payerName: string | null; paymentDate: string; amount: string }>;
}

const router = useRouter();
const data = ref<StaffDashboard | null>(null);
const loading = ref(false);
const errorMsg = ref('');
const activeCat = ref<'ALL' | Category>('ALL');
const actionOnly = ref(false);
const page = ref(1);
const PAGE_SIZE = 10;

const MONTHS_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
function fmtDate(iso: string): string {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${MONTHS_ID[d.getUTCMonth()].slice(0, 3)} ${d.getUTCFullYear()}`;
}
function shortRupiah(v: unknown): string {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e9) return `Rp ${(n / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 2 })} M`;
  if (Math.abs(n) >= 1e6) return `Rp ${(n / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 })} jt`;
  if (Math.abs(n) >= 1e3) return `Rp ${(n / 1e3).toLocaleString('id-ID', { maximumFractionDigits: 0 })} rb`;
  return formatRupiah(n);
}
const monthLabel = computed(() => {
  if (!data.value) return '';
  const [y, m] = data.value.month.split('-').map(Number);
  return `${MONTHS_ID[m - 1]} ${y}`;
});

/** Kartu ringkasan bulan ini: satu kartu per status, jumlah dan nominal. */
const SUMMARY_LOOK: Record<string, { icon: string; cls: string; hint: string }> = {
  DRAFT: { icon: 'list', cls: 'k-slate', hint: 'Belum dikirim' },
  WAIT_INVOICE: { icon: 'file', cls: 'k-amber', hint: 'Perlu dilengkapi Staf Unit' },
  WAIT_TREASURER: { icon: 'clock', cls: 'k-sky', hint: 'Sedang diperiksa Bendahara' },
  APPROVED: { icon: 'check', cls: 'k-green', hint: 'Sudah Final' },
};

const CATS: Array<{ key: 'ALL' | Category; label: string; icon: string }> = [
  { key: 'ALL', label: 'Semua', icon: 'grid' },
  { key: 'BUKU_HARIAN', label: 'Buku Harian', icon: 'list' },
  { key: 'INVOICE', label: 'Invoice & Pelanggan', icon: 'file' },
  { key: 'REKON', label: 'Rekonsiliasi & Bukti', icon: 'check' },
];
const catCount = (key: 'ALL' | Category) => {
  const d = data.value;
  if (!d) return 0;
  if (key === 'ALL') return actionOnly.value ? d.counts.action : d.counts.total;
  const c = d.counts.byCategory[key];
  return actionOnly.value ? c.action : c.total;
};

const filtered = computed(() =>
  (data.value?.rows ?? []).filter((r) => (activeCat.value === 'ALL' || r.category === activeCat.value) && (!actionOnly.value || r.tone !== 'info'))
);
const pageCount = computed(() => Math.max(1, Math.ceil(filtered.value.length / PAGE_SIZE)));
const pageRows = computed(() => filtered.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
watch([activeCat, actionOnly], () => (page.value = 1));

/** Buka menu terkait tanpa filter atau id di URL: daftar di menu tetap lengkap. */
function openRow(r: Row) {
  if (r.type === 'CUSTOMER_INCOMPLETE') return router.push('/penerimaan/master/pelanggan');
  if (r.category === 'INVOICE') return router.push({ path: '/revenue', query: { tab: 'invoices' } });
  return router.push({ path: '/revenue', query: { tab: 'buku_harian' } });
}
const MENU_OF: Record<string, string> = { BUKU_HARIAN: 'Buku Harian', INVOICE: 'Invoice', REKON: 'Buku Harian' };
const menuLabel = (r: Row) => (r.type === 'CUSTOMER_INCOMPLETE' ? 'Pelanggan' : MENU_OF[r.category]);

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    data.value = (await apiFetch<StaffDashboard>('/revenue/staff-dashboard')).data;
  } catch (err: any) {
    errorMsg.value = err.message || 'Gagal memuat ringkasan.';
  } finally {
    loading.value = false;
  }
}
onMounted(load);
</script>

<template>
  <div class="sd">
    <!-- Kepala halaman -->
    <section class="sd-hero">
      <div class="sd-hero-text">
        <span class="sd-crumb">Penerimaan · {{ data?.unit?.name || 'Unit' }}</span>
        <h1>Ringkasan Pencatatan</h1>
        <p v-if="data">
          {{ fmtDate(data.today) }} ·
          <template v-if="data.counts.action > 0">
            <strong>{{ data.counts.action }}</strong> hal perlu Anda tindak lanjuti<template v-if="data.counts.urgent">, {{ data.counts.urgent }} mendesak</template>
          </template>
          <template v-else>Semua pencatatan beres</template>
        </p>
      </div>
      <div class="sd-hero-actions">
        <button type="button" class="sd-btn ghost" :disabled="loading" @click="load">
          <DxIcon name="trend" :size="15" /> Muat ulang
        </button>
        <button type="button" class="sd-btn primary" @click="router.push({ path: '/revenue', query: { tab: 'buku_harian' } })">
          <DxIcon name="list" :size="15" /> Buka Buku Harian
        </button>
      </div>
    </section>

    <div v-if="errorMsg" class="sd-error">{{ errorMsg }}</div>
    <div v-else-if="loading && !data" class="sd-skeleton">
      <div v-for="n in 4" :key="n" class="sd-skel-card"></div>
    </div>

    <template v-if="data">
      <!-- Ringkasan bulan ini -->
      <section class="sd-kpis" :aria-label="`Ringkasan ${monthLabel}`">
        <article v-for="s in data.summary.items" :key="s.key" class="sd-kpi" :class="SUMMARY_LOOK[s.key]?.cls">
          <div class="sd-kpi-top">
            <span class="sd-kpi-lbl">{{ s.label }}</span>
            <span class="sd-kpi-ico"><DxIcon :name="SUMMARY_LOOK[s.key]?.icon || 'dots'" :size="17" /></span>
          </div>
          <strong class="sd-kpi-val">{{ s.count }} <small>catatan</small></strong>
          <span class="sd-kpi-amt">{{ shortRupiah(s.amount) }}</span>
          <span class="sd-kpi-hint">{{ SUMMARY_LOOK[s.key]?.hint }}</span>
        </article>
      </section>
      <p class="sd-kpi-foot">
        {{ monthLabel }}: {{ data.summary.totalCount }} catatan, total {{ formatRupiah(data.summary.totalAmount) }}<template v-if="data.summary.adhocCount">
          · termasuk {{ data.summary.adhocCount }} Adhoc (di luar DRAUK)</template>
      </p>

      <div class="sd-main">
        <!-- Tabel tindakan -->
        <section class="sd-panel sd-table-panel">
          <div class="sd-panel-head">
            <div>
              <h2>Daftar Tindakan</h2>
              <span class="sd-muted">Paling mendesak di atas. Klik Buka untuk ke menunya.</span>
            </div>
            <label class="sd-switch">
              <input v-model="actionOnly" type="checkbox" />
              <span class="sd-switch-track"><span class="sd-switch-dot"></span></span>
              Perlu tindakan saja
            </label>
          </div>

          <div class="sd-tabs" role="tablist" aria-label="Kelompok tindakan">
            <button
              v-for="c in CATS"
              :key="c.key"
              type="button"
              role="tab"
              class="sd-tab"
              :class="{ active: activeCat === c.key }"
              :aria-selected="activeCat === c.key"
              @click="activeCat = c.key"
            >
              <DxIcon :name="c.icon" :size="14" />
              {{ c.label }}
              <span class="sd-tab-count">{{ catCount(c.key) }}</span>
            </button>
          </div>

          <div v-if="!filtered.length" class="sd-empty">
            <span class="sd-empty-ico"><DxIcon name="check" :size="22" /></span>
            <strong>Tidak ada yang perlu ditindaklanjuti</strong>
            <span>Pencatatan di kelompok ini sudah beres.</span>
          </div>
          <div v-else class="sd-table-wrap">
            <table class="sd-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Dokumen</th>
                  <th>Pembayar / Pelanggan</th>
                  <th>Keterangan</th>
                  <th class="num">Aksi</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in pageRows" :key="r.key">
                  <td><span class="sd-pill" :class="`tone-${r.tone}`"><i></i>{{ r.label }}</span></td>
                  <td class="nowrap">
                    <span class="mono">{{ r.docNumber }}</span>
                    <small>{{ fmtDate(r.date) }}</small>
                  </td>
                  <td class="party" :title="r.party">{{ r.party }}</td>
                  <td class="note" :title="r.note">{{ r.note }}</td>
                  <td class="num">
                    <button type="button" class="sd-open" :title="`Buka menu ${menuLabel(r)}`" @click="openRow(r)">
                      {{ menuLabel(r) }} <DxIcon name="chevron" :size="14" class="sd-chev" />
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="pageCount > 1" class="sd-pager">
            <span class="sd-muted">{{ (page - 1) * PAGE_SIZE + 1 }}–{{ Math.min(page * PAGE_SIZE, filtered.length) }} dari {{ filtered.length }}</span>
            <div>
              <button type="button" class="sd-btn ghost sm" :disabled="page <= 1" @click="page--">Sebelumnya</button>
              <button type="button" class="sd-btn ghost sm" :disabled="page >= pageCount" @click="page++">Berikutnya</button>
            </div>
          </div>
        </section>

        <!-- Kwitansi terbit terbaru -->
        <section class="sd-panel sd-kw-panel">
          <div class="sd-panel-head">
            <div>
              <h2>Kwitansi Terbit Terbaru</h2>
              <span class="sd-muted">Siap dicetak untuk pembayar</span>
            </div>
            <button type="button" class="sd-link" @click="router.push({ path: '/revenue', query: { tab: 'kwitansi' } })">Semua</button>
          </div>
          <div v-if="!data.recentKwitansi.length" class="sd-empty small">
            <span class="sd-empty-ico"><DxIcon name="file" :size="20" /></span>
            <span>Belum ada kwitansi terbit.</span>
          </div>
          <ul v-else class="sd-kw">
            <li v-for="k in data.recentKwitansi" :key="k.paymentId">
              <span class="sd-kw-ico"><DxIcon name="file" :size="16" /></span>
              <span class="sd-kw-text">
                <strong class="mono">{{ k.kwitansiNumber }}</strong>
                <small>{{ k.payerName || '-' }} · {{ fmtDate(k.paymentDate) }}</small>
              </span>
              <span class="sd-kw-amt">{{ shortRupiah(k.amount) }}</span>
            </li>
          </ul>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sd { display: flex; flex-direction: column; gap: 18px; padding-bottom: 32px; color: #111827; }

/* Kepala */
.sd-hero {
  position: relative; overflow: hidden; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap;
  padding: 22px 24px; border-radius: 16px; color: #fff;
  background: linear-gradient(135deg, #0b2144 0%, #034693 60%, #1d6fd1 100%);
  box-shadow: 0 10px 24px -12px rgba(3, 70, 147, 0.55);
}
.sd-hero::after {
  content: ''; position: absolute; width: 220px; height: 220px; right: -60px; top: -90px; border-radius: 999px;
  background: rgba(255, 255, 255, 0.09); pointer-events: none;
}
.sd-hero-text { position: relative; z-index: 1; }
.sd-crumb { font-size: 12px; opacity: 0.8; }
.sd-hero h1 { margin: 4px 0 4px; font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
.sd-hero p { margin: 0; font-size: 13.5px; opacity: 0.92; }
.sd-hero-actions { position: relative; z-index: 1; display: flex; gap: 8px; }
.sd-btn {
  display: inline-flex; align-items: center; gap: 6px; border-radius: 10px; padding: 8px 14px; font-size: 13px; font-weight: 600;
  cursor: pointer; border: 1px solid transparent; transition: background 0.15s, border-color 0.15s;
}
.sd-btn.primary { background: #fff; color: #034693; }
.sd-btn.primary:hover { background: #eef4ff; }
.sd-hero .sd-btn.ghost { background: rgba(255, 255, 255, 0.12); border-color: rgba(255, 255, 255, 0.28); color: #fff; }
.sd-hero .sd-btn.ghost:hover { background: rgba(255, 255, 255, 0.2); }
.sd-btn.ghost { background: #fff; border-color: #e5e7eb; color: #374151; }
.sd-btn.ghost:hover:not(:disabled) { border-color: #c7d2fe; color: #034693; }
.sd-btn.sm { padding: 5px 10px; font-size: 12px; }
.sd-btn:disabled { opacity: 0.55; cursor: default; }
.sd-error { padding: 12px 14px; border-radius: 10px; background: #fef2f2; color: #b91c1c; font-size: 13px; }
.sd-skeleton { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
.sd-skel-card { height: 118px; border-radius: 14px; background: linear-gradient(90deg, #f3f4f6, #e5e7eb, #f3f4f6); background-size: 200% 100%; animation: sd-shimmer 1.2s infinite; }
@keyframes sd-shimmer { to { background-position: -200% 0; } }

/* Ringkasan */
.sd-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; }
.sd-kpi {
  position: relative; display: flex; flex-direction: column; gap: 4px; padding: 16px 18px; border-radius: 14px;
  background: #fff; border: 1px solid #e5e7eb; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); overflow: hidden;
}
.sd-kpi::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 4px; background: var(--k-accent); }
.sd-kpi-top { display: flex; justify-content: space-between; align-items: center; }
.sd-kpi-lbl { font-size: 12.5px; font-weight: 600; color: #4b5563; }
.sd-kpi-ico { width: 32px; height: 32px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; background: var(--k-soft); color: var(--k-accent); }
.sd-kpi-val { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.sd-kpi-val small { font-size: 12px; font-weight: 500; color: #6b7280; letter-spacing: 0; }
.sd-kpi-amt { font-size: 14px; font-weight: 600; color: var(--k-accent); font-variant-numeric: tabular-nums; }
.sd-kpi-hint { font-size: 11.5px; color: #9ca3af; }
.k-slate { --k-accent: #475569; --k-soft: #f1f5f9; }
.k-amber { --k-accent: #d97706; --k-soft: #fffbeb; }
.k-sky { --k-accent: #0284c7; --k-soft: #f0f9ff; }
.k-green { --k-accent: #059669; --k-soft: #ecfdf5; }
.sd-kpi-foot { margin: -6px 2px 0; font-size: 12px; color: #6b7280; }

/* Panel */
.sd-main { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: start; }
.sd-panel { background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 18px 20px; min-width: 0; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.sd-panel-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 12px; }
.sd-panel-head h2 { margin: 0 0 2px; font-size: 15px; font-weight: 600; }
.sd-muted { font-size: 12px; color: #6b7280; }
.sd-link { background: none; border: none; padding: 0; font-size: 12.5px; font-weight: 600; color: #034693; cursor: pointer; }
.sd-link:hover { text-decoration: underline; }

/* Saklar */
.sd-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: #374151; cursor: pointer; white-space: nowrap; user-select: none; }
.sd-switch input { position: absolute; opacity: 0; pointer-events: none; }
.sd-switch-track { width: 32px; height: 18px; border-radius: 999px; background: #d1d5db; position: relative; transition: background 0.15s; }
.sd-switch-dot { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 999px; background: #fff; transition: transform 0.15s; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2); }
.sd-switch input:checked + .sd-switch-track { background: #034693; }
.sd-switch input:checked + .sd-switch-track .sd-switch-dot { transform: translateX(14px); }
.sd-switch input:focus-visible + .sd-switch-track { outline: 2px solid #93c5fd; outline-offset: 2px; }

/* Tab kelompok */
.sd-tabs { display: flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 10px; margin-bottom: 12px; overflow-x: auto; }
.sd-tab {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border: none; border-radius: 8px; background: transparent;
  font-size: 12.5px; font-weight: 500; color: #4b5563; cursor: pointer; white-space: nowrap;
}
.sd-tab:hover { color: #111827; }
.sd-tab.active { background: #fff; color: #034693; font-weight: 600; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08); }
.sd-tab-count { min-width: 20px; padding: 0 6px; border-radius: 999px; background: #e5e7eb; color: #374151; font-size: 11px; font-weight: 600; text-align: center; line-height: 18px; }
.sd-tab.active .sd-tab-count { background: #034693; color: #fff; }

/* Tabel */
.sd-table-wrap { overflow-x: auto; }
.sd-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.sd-table th { text-align: left; padding: 9px 10px; font-size: 11.5px; font-weight: 600; color: #6b7280; text-transform: uppercase; letter-spacing: 0.03em; border-bottom: 1px solid #e5e7eb; background: #fafafa; }
.sd-table td { padding: 11px 10px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
.sd-table tbody tr:hover { background: #f8fafc; }
.sd-table .num { text-align: right; }
.sd-table .nowrap { white-space: nowrap; }
.sd-table td.nowrap small { display: block; font-size: 11.5px; color: #9ca3af; margin-top: 1px; }
.sd-table .party { max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.sd-table .note { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #4b5563; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
.sd-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.sd-pill i { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
.sd-pill.tone-bad { background: #fef2f2; color: #dc2626; }
.sd-pill.tone-warn { background: #fffbeb; color: #b45309; }
.sd-pill.tone-info { background: #eff6ff; color: #034693; }
.sd-open {
  display: inline-flex; align-items: center; gap: 4px; padding: 5px 10px; border-radius: 8px; border: 1px solid #e5e7eb; background: #fff;
  font-size: 12px; font-weight: 600; color: #034693; cursor: pointer; white-space: nowrap;
}
.sd-open:hover { border-color: #034693; background: #eef4ff; }
.sd-chev { transform: rotate(-90deg); }
.sd-pager { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding-top: 12px; }
.sd-pager > div { display: flex; gap: 6px; }

.sd-empty { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 28px 10px; text-align: center; font-size: 12.5px; color: #6b7280; }
.sd-empty strong { font-size: 13.5px; color: #111827; }
.sd-empty.small { padding: 18px 10px; }
.sd-empty-ico { width: 42px; height: 42px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; background: #ecfdf5; color: #059669; margin-bottom: 4px; }

/* Kwitansi */
.sd-kw { list-style: none; margin: 0; padding: 0; }
.sd-kw li { display: flex; align-items: center; gap: 10px; padding: 10px 0; }
.sd-kw li + li { border-top: 1px solid #f1f5f9; }
.sd-kw-ico { width: 32px; height: 32px; border-radius: 9px; flex: none; display: inline-flex; align-items: center; justify-content: center; background: #ecfdf5; color: #059669; }
.sd-kw-text { display: flex; flex-direction: column; min-width: 0; flex: 1; line-height: 1.35; }
.sd-kw-text strong { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-kw-text small { font-size: 11.5px; color: #6b7280; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-kw-amt { font-size: 12.5px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }

@media (max-width: 1100px) {
  .sd-main { grid-template-columns: 1fr; }
}
@media (max-width: 680px) {
  .sd-skeleton { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .sd-hero { padding: 18px; }
}
</style>
