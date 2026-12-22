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
const PAGE_SIZE = 5;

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
  DRAFT: { icon: 'list', cls: 'grad-navy', hint: 'Belum dikirim' },
  WAIT_INVOICE: { icon: 'file', cls: 'grad-amber', hint: 'Perlu dilengkapi' },
  WAIT_TREASURER: { icon: 'clock', cls: 'grad-sky', hint: 'Diperiksa Bendahara' },
  APPROVED: { icon: 'check', cls: 'grad-green', hint: 'Sudah Final' },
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
/** Nomor halaman; 0 = celah (…) kalau halaman banyak. */
const pageList = computed<number[]>(() => {
  const total = pageCount.value;
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const cur = page.value;
  const set = [...new Set([1, total, cur - 1, cur, cur + 1].filter((n) => n >= 1 && n <= total))].sort((a, b) => a - b);
  const out: number[] = [];
  set.forEach((n, i) => {
    if (i && n - set[i - 1] > 1) out.push(0);
    out.push(n);
  });
  return out;
});
const pageRows = computed(() => filtered.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
watch([activeCat, actionOnly], () => (page.value = 1));

/**
 * Klik baris: buka menu tujuan lalu langsung buka catatannya (seperti alert finalisasi ke Rekonsiliasi).
 * Tujuan dikirim lewat history state, bukan query URL, jadi daftar di menu tetap lengkap.
 */
function openRow(r: Row) {
  if (r.type === 'CUSTOMER_INCOMPLETE') return router.push({ path: '/penerimaan/master/pelanggan', state: { openCustomer: r.id } });
  if (r.category === 'INVOICE') return router.push({ path: '/revenue', query: { tab: 'invoices' }, state: { openTarget: { kind: 'INVOICE', id: r.id, action: r.type } } });
  return router.push({ path: '/revenue', query: { tab: 'buku_harian' }, state: { openTarget: { kind: 'BH', id: r.id, month: r.date.slice(0, 7), action: r.type } } });
}
function openKwitansi(k: StaffDashboard['recentKwitansi'][number]) {
  router.push({ path: '/revenue', query: { tab: 'kwitansi' }, state: { openTarget: { kind: 'KWITANSI', id: k.paymentId, month: k.paymentDate.slice(0, 7) } } });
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
    <!-- Kepala halaman, sama dengan dashboard Penerimaan lain -->
    <section class="sd-head">
      <div class="sd-title">
        <span class="sd-crumb">Penerimaan · Dashboard</span>
        <h1>Ringkasan Pencatatan{{ data?.unit ? ` · ${data.unit.name}` : '' }}</h1>
        <p v-if="data">
          {{ fmtDate(data.today) }} ·
          <template v-if="data.counts.action > 0">
            {{ data.counts.action }} hal perlu Anda tindak lanjuti<template v-if="data.counts.urgent">, {{ data.counts.urgent }} mendesak</template>
          </template>
          <template v-else>Semua pencatatan beres</template>
        </p>
      </div>
      <div class="sd-filters">
        <button type="button" class="sd-btn ghost" :disabled="loading" @click="load">Muat ulang</button>
        <button type="button" class="sd-btn primary" @click="router.push({ path: '/revenue', query: { tab: 'buku_harian' } })">Buka Buku Harian</button>
      </div>
    </section>

    <div v-if="errorMsg" class="sd-error">{{ errorMsg }}</div>
    <div v-else-if="loading && !data" class="sd-skeleton">
      <div v-for="n in 4" :key="n" class="sd-skel-card"></div>
    </div>

    <template v-if="data">
      <!-- Ringkasan bulan ini -->
      <section class="sd-kpis" :aria-label="`Ringkasan ${monthLabel}`">
        <div v-for="s in data.summary.items" :key="s.key" class="kpi" :class="SUMMARY_LOOK[s.key]?.cls">
          <span class="k-ico"><DxIcon :name="SUMMARY_LOOK[s.key]?.icon || 'dots'" /></span>
          <span class="k-lbl">{{ s.label }} · {{ monthLabel }}</span>
          <strong>{{ shortRupiah(s.amount) }}</strong>
          <span class="k-sub">{{ s.count }} catatan · {{ SUMMARY_LOOK[s.key]?.hint }}</span>
        </div>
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
              <span class="sd-muted">Paling mendesak di atas. Klik baris untuk membukanya.</span>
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
          <div v-else>
            <table class="sd-table">
              <colgroup>
                <col style="width: 21%" />
                <col style="width: 19%" />
                <col style="width: 21%" />
                <col />
              </colgroup>
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Dokumen</th>
                  <th>Pembayar / Pelanggan</th>
                  <th>Keterangan</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="r in pageRows"
                  :key="r.key"
                  class="sd-row"
                  tabindex="0"
                  :title="`Buka di menu ${menuLabel(r)}`"
                  @click="openRow(r)"
                  @keydown.enter.prevent="openRow(r)"
                >
                  <td><span class="sd-pill" :class="`tone-${r.tone}`"><i></i>{{ r.label }}</span></td>
                  <td class="doc">
                    <span class="mono">{{ r.docNumber }}</span>
                    <small>{{ fmtDate(r.date) }}</small>
                  </td>
                  <td class="party" :title="r.party">{{ r.party }}</td>
                  <td class="note" :title="r.note">{{ r.note }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="pageCount > 1" class="sd-pager">
            <span class="sd-muted">{{ (page - 1) * PAGE_SIZE + 1 }}–{{ Math.min(page * PAGE_SIZE, filtered.length) }} dari {{ filtered.length }}</span>
            <nav class="sd-pages" aria-label="Halaman tabel">
              <template v-for="(n, i) in pageList" :key="i">
                <span v-if="n === 0" class="sd-page-gap">…</span>
                <button v-else type="button" class="sd-page" :class="{ on: n === page }" :aria-current="n === page ? 'page' : undefined" @click="page = n">{{ n }}</button>
              </template>
            </nav>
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
            <li v-for="k in data.recentKwitansi" :key="k.paymentId" class="sd-kw-row" tabindex="0" title="Buka kwitansi" @click="openKwitansi(k)" @keydown.enter.prevent="openKwitansi(k)">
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

/* Kepala (sama dengan PenerimaanDashboard) */
.sd-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 16px; }
.sd-title { display: flex; flex-direction: column; gap: 4px; }
.sd-crumb { font-size: 12.5px; color: #6b7280; }
.sd-title h1 { margin: 0; font-size: 26px; font-weight: 700; color: #0b2144; letter-spacing: -0.02em; }
.sd-title p { margin: 0; font-size: 13px; color: #6b7280; }
.sd-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.sd-btn {
  display: inline-flex; align-items: center; gap: 6px; height: 40px; border-radius: 8px; padding: 0 14px; font-size: 13px; font-weight: 600;
  cursor: pointer; border: 1px solid transparent; transition: background 0.15s, border-color 0.15s;
}
.sd-btn.primary { background: #034693; color: #fff; }
.sd-btn.primary:hover { background: #02356f; }
.sd-btn.ghost { background: #fff; border-color: #e5e7eb; color: #374151; }
.sd-btn.ghost:hover:not(:disabled) { border-color: #c7d2fe; color: #034693; }
.sd-btn:disabled { opacity: 0.55; cursor: default; }
.sd-error { padding: 12px 14px; border-radius: 10px; background: #fef2f2; color: #b91c1c; font-size: 13px; }
.sd-skeleton { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
.sd-skel-card { height: 118px; border-radius: 12px; background: linear-gradient(90deg, #f3f4f6, #e5e7eb, #f3f4f6); background-size: 200% 100%; animation: sd-shimmer 1.2s infinite; }
@keyframes sd-shimmer { to { background-position: -200% 0; } }

/* Kartu (sama dengan kartu KPI PenerimaanDashboard) */
.sd-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 16px; }
.kpi {
  position: relative; overflow: hidden; border-radius: 12px; padding: 18px 20px; color: #fff;
  display: flex; flex-direction: column; gap: 6px; min-width: 0; box-shadow: 0 4px 14px -4px rgba(17, 24, 39, 0.16);
}
.kpi::before {
  content: ''; position: absolute; width: 124px; height: 124px; right: -28px; top: -28px; border-radius: 9999px;
  background: rgba(255, 255, 255, 0.12); pointer-events: none;
}
.kpi > * { position: relative; z-index: 1; }
.k-ico {
  position: absolute !important; top: 16px; right: 16px; width: 38px; height: 38px; border-radius: 8px;
  background: rgba(255, 255, 255, 0.18); display: inline-flex; align-items: center; justify-content: center;
}
.k-lbl { font-size: 12.5px; opacity: 0.92; padding-right: 46px; }
.kpi strong { font-size: 24px; letter-spacing: -0.02em; }
.k-sub { font-size: 12px; opacity: 0.9; }
.grad-navy { background: linear-gradient(135deg, #0b2144 0%, #034693 100%); }
.grad-amber { background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); }
.grad-sky { background: linear-gradient(135deg, #38bdf8 0%, #0284c7 100%); }
.grad-green { background: linear-gradient(135deg, #34d399 0%, #059669 100%); }
.sd-kpi-foot { margin: -8px 2px 0; font-size: 12px; color: #6b7280; }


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

/* Tabel: lebar tetap, teks panjang dipotong, tanpa scroll horizontal */
.sd-table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 13px; }
.sd-table th { text-align: left; padding: 9px 10px; font-size: 11.5px; font-weight: 600; color: #6b7280; text-transform: uppercase; letter-spacing: 0.03em; border-bottom: 1px solid #e5e7eb; background: #fafafa; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-table td { padding: 11px 10px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-row { cursor: pointer; transition: background 0.12s; }
.sd-row:hover, .sd-row:focus-visible { background: #f5f8ff; outline: none; }
.sd-row:hover .party, .sd-row:focus-visible .party { color: #034693; }
.sd-table .num { text-align: right; }
.sd-table td.doc .mono { display: block; overflow: hidden; text-overflow: ellipsis; }
.sd-table td.doc small { display: block; font-size: 11.5px; color: #9ca3af; margin-top: 1px; }
.sd-table .party { font-weight: 500; }
.sd-table .note { color: #4b5563; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
.sd-pill { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 3px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sd-pill i { flex: none; width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
.sd-pill.tone-bad { background: #fef2f2; color: #dc2626; }
.sd-pill.tone-warn { background: #fffbeb; color: #b45309; }
.sd-pill.tone-info { background: #eff6ff; color: #034693; }
.sd-pager { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding-top: 12px; flex-wrap: wrap; }
.sd-pages { display: flex; gap: 2px; align-items: center; }
.sd-page {
  min-width: 24px; height: 26px; padding: 0 4px; border: none; border-radius: 6px; background: none;
  font-size: 13px; color: #6b7280; cursor: pointer; font-variant-numeric: tabular-nums;
}
.sd-page:hover:not(.on) { color: #111827; }
.sd-page.on { color: #034693; font-weight: 700; background: #eef4ff; }
.sd-page-gap { padding: 0 4px; color: #9ca3af; }

.sd-empty { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 28px 10px; text-align: center; font-size: 12.5px; color: #6b7280; }
.sd-empty strong { font-size: 13.5px; color: #111827; }
.sd-empty.small { padding: 18px 10px; }
.sd-empty-ico { width: 42px; height: 42px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; background: #ecfdf5; color: #059669; margin-bottom: 4px; }

/* Kwitansi */
.sd-kw { list-style: none; margin: 0; padding: 0; }
.sd-kw li { display: flex; align-items: center; gap: 10px; padding: 10px 0; }
.sd-kw li + li { border-top: 1px solid #f1f5f9; }
.sd-kw-row { cursor: pointer; border-radius: 8px; margin: 0 -8px; padding-left: 8px !important; padding-right: 8px !important; }
.sd-kw-row:hover, .sd-kw-row:focus-visible { background: #f5f8ff; outline: none; }
.sd-kw-ico { width: 32px; height: 32px; border-radius: 9px; flex: none; display: inline-flex; align-items: center; justify-content: center; background: #ecfdf5; color: #059669; }
.sd-kw-text { display: flex; flex-direction: column; min-width: 0; flex: 1; line-height: 1.35; }
.sd-kw-text strong { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-kw-text small { font-size: 11.5px; color: #6b7280; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sd-kw-amt { font-size: 12.5px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }

@media (max-width: 1100px) {
  .sd-main { grid-template-columns: 1fr; }
}
@media (max-width: 760px) {
  .sd-table col:nth-child(4), .sd-table th:nth-child(4), .sd-table td:nth-child(4) { display: none; }
}
@media (max-width: 680px) {
  .sd-skeleton { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
