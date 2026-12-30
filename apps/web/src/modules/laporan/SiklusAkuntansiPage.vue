<script setup lang="ts">
import './report.css';
import { useLedgerFilters, useBookMonth } from './filters';
/**
 * FIN-58: Siklus akuntansi bulanan dengan kaidah UT.
 * Tutup Buku Bulanan: daftar cek otomatis, Manajer Keuangan menutup bulan dengan satu klik (penyusutan dicatat otomatis),
 * jurnal koreksi untuk salah catat, dan buka kembali dengan alasan.
 * Neraca Lajur: neraca saldo, penyesuaian, neraca saldo disesuaikan, Laporan Aktivitas, Posisi Keuangan.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import StepHint from './StepHint.vue';
import { acc, fmtDate } from './ledger';
import { downloadWorksheetPdf, type WorksheetRow, type WorksheetTotals } from './ledgerPdf';

interface Unit { id: string; code: string; name: string }
interface Coa { code: string; name: string; type: string; isActive?: boolean }
interface Period { id: string; code: string; name: string; startDate?: string }
interface Can { correct: boolean; close: boolean; reopen: boolean }
interface Month {
  id: string;
  code: string;
  name: string;
  status: 'OPEN' | 'LOCKED' | 'CLOSED';
  startDate: string;
  endDate: string;
  closedAt: string | null;
  closedByName: string | null;
  closeNote: string | null;
  reopenReason: string | null;
  can: Can;
}
interface Check { key: string; label: string; ok: boolean; required: boolean; detail: string; link?: string }
interface Adjustment {
  id: string;
  journalNumber: string;
  entryDate: string;
  adjustmentType: string | null;
  sourceType: string;
  description: string;
  unit: string;
  amount: number;
  createdByName: string;
  lines: { accountCode: string; accountName: string; debit: number; credit: number }[];
}
interface MonthDetail extends Month {
  checks: Check[];
  ready: boolean;
  adjustmentTypes: Record<string, string>;
  corrections: Adjustment[];
}

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();
const tab = ref<'tutup' | 'lajur'>(route.query.tab === 'lajur' ? 'lajur' : 'tutup');
const errorMsg = ref('');
const okMsg = ref('');
const units = ref<Unit[]>([]);
const coa = ref<Coa[]>([]);
const periods = ref<Period[]>([]);

// ------------------------------------------------------------ Tutup buku
const thisYear = new Date().getFullYear();
const bookMonth = useBookMonth();
const year = ref(Number(bookMonth.value.slice(0, 4)));
const months = ref<Month[]>([]);
const selectedId = ref('');
const detail = ref<MonthDetail | null>(null);
const loadingMonths = ref(true);
const loadingDetail = ref(false);
const busy = ref(false);
const closeNote = ref('');
const reopenReason = ref('');
const showReopen = ref(false);

const STATUS: Record<string, { label: string; cls: string }> = {
  OPEN: { label: 'Terbuka', cls: 'open' },
  LOCKED: { label: 'Dikunci', cls: 'locked' },
  CLOSED: { label: 'Ditutup', cls: 'closed' },
};
const statusOf = (m: { status: string }) => STATUS[m.status] ?? { label: m.status, cls: '' };
const pDate = (iso: string) => new Date(iso).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthShort = (iso: string) => new Date(iso).toLocaleDateString('id-ID', { month: 'short', timeZone: 'UTC' });
const monthLong = (iso: string) => new Date(iso).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '');

let monthRequest = 0;
async function loadMonths() {
  const request = ++monthRequest;
  loadingMonths.value = true;
  try {
    const res = await api.get<Month[]>(`/siklus/bulan?year=${year.value}`);
    if (request !== monthRequest) return;
    months.value = res.data ?? [];
    if (!months.value.some((m) => m.id === selectedId.value)) {
      // Utamakan periode dari laporan yang baru dibuka.
      selectedId.value = (months.value.find(m => m.code === 'FP-' + bookMonth.value) ?? months.value.find((m) => m.status !== 'CLOSED') ?? months.value[months.value.length - 1])?.id ?? '';
    }
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat periode.';
  } finally {
    if (request === monthRequest) loadingMonths.value = false;
  }
}

let detailRequest = 0;
async function loadDetail() {
  const request = ++detailRequest;
  detail.value = null;
  if (!selectedId.value) {
    loadingDetail.value = false;
    return;
  }
  loadingDetail.value = true;
  try {
    const result = (await api.get<MonthDetail>(`/siklus/bulan/${selectedId.value}`)).data ?? null;
    if (request === detailRequest) detail.value = result;
  } catch (err) {
    if (request !== detailRequest) return;
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat bulan.';
  } finally {
    if (request === detailRequest) loadingDetail.value = false;
  }
}

async function act(path: string, body: unknown, success: string) {
  if (!detail.value) return;
  busy.value = true;
  errorMsg.value = '';
  okMsg.value = '';
  try {
    await api.post(`/siklus/bulan/${detail.value.id}/${path}`, body);
    okMsg.value = success;
    closeNote.value = '';
    reopenReason.value = '';
    showReopen.value = false;
    await Promise.all([loadMonths(), loadDetail()]);
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Aksi gagal. Coba lagi.';
  } finally {
    busy.value = false;
  }
}

const requiredLeft = computed(() => detail.value?.checks.filter((c) => c.required && !c.ok).length ?? 0);
const progress = computed(() => {
  const all = detail.value?.checks ?? [];
  return all.length ? Math.round((all.filter((c) => c.ok).length / all.length) * 100) : 0;
});

// ------------------------------------------------------------ Form penyesuaian
interface Line { accountCode: string; debit: number | null; credit: number | null }
const showForm = ref(false);
const form = ref({ adjustmentType: 'KOREKSI', entryDate: '', businessUnitId: '', description: '', lines: [] as Line[] });
const formError = ref('');
const activeCoa = computed(() => coa.value.filter((a) => a.isActive !== false));
const formDebit = computed(() => form.value.lines.reduce((s, l) => s + (Number(l.debit) || 0), 0));
const formCredit = computed(() => form.value.lines.reduce((s, l) => s + (Number(l.credit) || 0), 0));
const formBalanced = computed(() => formDebit.value > 0 && Math.round(formDebit.value * 100) === Math.round(formCredit.value * 100));

function openForm() {
  const end = detail.value?.endDate.slice(0, 10) ?? '';
  form.value = { adjustmentType: 'KOREKSI', entryDate: end, businessUnitId: units.value[0]?.id ?? '', description: '', lines: [{ accountCode: '', debit: null, credit: null }, { accountCode: '', debit: null, credit: null }] };
  formError.value = '';
  showForm.value = true;
}

async function submitAdjustment() {
  formError.value = '';
  const lines = form.value.lines.filter((l) => l.accountCode && ((Number(l.debit) || 0) > 0 || (Number(l.credit) || 0) > 0));
  if (lines.length < 2) {
    formError.value = 'Isi minimal dua baris: satu debit dan satu kredit.';
    return;
  }
  if (!formBalanced.value) {
    formError.value = 'Jumlah debit dan kredit harus sama.';
    return;
  }
  busy.value = true;
  try {
    await api.post(`/siklus/bulan/${detail.value!.id}/koreksi`, {
      ...form.value,
      lines: lines.map((l) => ({ accountCode: l.accountCode, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 })),
    });
    showForm.value = false;
    okMsg.value = 'Jurnal koreksi tercatat.';
    await Promise.all([loadMonths(), loadDetail()]);
  } catch (err) {
    formError.value = err instanceof ApiClientError ? err.message : 'Gagal menyimpan jurnal koreksi.';
  } finally {
    busy.value = false;
  }
}

// ------------------------------------------------------------ Neraca lajur
const { unitId: wsUnit, periodId: wsPeriod, restore } = useLedgerFilters(units, periods);
const ws = ref<{ rows: WorksheetRow[]; totals: WorksheetTotals; surplus: number; balanced: Record<string, boolean>; period: { code: string; name: string } | null } | null>(null);
const loadingWs = ref(false);
const COLS = ['tbDebit', 'tbCredit', 'adjDebit', 'adjCredit', 'adjustedDebit', 'adjustedCredit', 'actDebit', 'actCredit', 'posDebit', 'posCredit'] as const;
const periodOptions = computed(() =>
  [...periods.value]
    .filter((p) => p.code.startsWith('FP-') || p.code.startsWith('FY-'))
    .sort((a, b) => b.code.replace(/^F[PY]-/, '').slice(0, 4).localeCompare(a.code.replace(/^F[PY]-/, '').slice(0, 4)) || (a.code.startsWith('FY-') ? -1 : 1) - (b.code.startsWith('FY-') ? -1 : 1) || a.code.localeCompare(b.code))
);
const periodOption = (p: Period) => (p.code.startsWith('FY-') ? `Tahun ${p.code.slice(3)}` : p.startDate ? monthLong(p.startDate) : p.name);
const wsUnitLabel = computed(() => (wsUnit.value ? units.value.find((u) => u.id === wsUnit.value)?.name ?? 'Unit' : 'Konsolidasi Seluruh Unit PMO UTama'));
const wsPeriodLabel = computed(() => {
  const p = periods.value.find((x) => x.id === wsPeriod.value);
  return p ? periodOption(p) : 'Seluruh periode';
});
const sx = computed(() => ws.value?.surplus ?? 0);
const finalAct = computed(() => (ws.value ? [ws.value.totals.actDebit + Math.max(sx.value, 0), ws.value.totals.actCredit + Math.max(-sx.value, 0)] : [0, 0]));
const finalPos = computed(() => (ws.value ? [ws.value.totals.posDebit + Math.max(-sx.value, 0), ws.value.totals.posCredit + Math.max(sx.value, 0)] : [0, 0]));

async function loadWorksheet() {
  loadingWs.value = true;
  try {
    const q = new URLSearchParams();
    if (wsUnit.value) q.set('businessUnitId', wsUnit.value);
    if (wsPeriod.value) q.set('fiscalPeriodId', wsPeriod.value);
    ws.value = (await api.get<any>(`/siklus/neraca-lajur?${q}`)).data ?? null;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat neraca lajur.';
  } finally {
    loadingWs.value = false;
  }
}

async function worksheetPdf() {
  if (!ws.value) return;
  const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const unitCode = wsUnit.value ? units.value.find((u) => u.id === wsUnit.value)?.code ?? 'Unit' : 'Konsolidasi';
  try {
    await downloadWorksheetPdf(ws.value.rows, ws.value.totals, ws.value.surplus, { unitLabel: wsUnitLabel.value, periodLabel: wsPeriodLabel.value, printedBy: auth.user?.fullName ?? 'Pengguna' }, `Neraca-Lajur-${slug(unitCode)}-${slug(ws.value.period?.code ?? 'Semua-Periode')}.pdf`);
  } catch {
    errorMsg.value = 'Gagal membuat PDF. Coba lagi.';
  }
}

function openWorksheetFor(m: { id: string }) {
  wsPeriod.value = m.id;
  tab.value = 'lajur';
}

watch(tab, (t) => {
  router.replace({ query: { ...route.query, tab: t === 'lajur' ? 'lajur' : undefined } });
  if (t === 'lajur' && !ws.value) loadWorksheet();
});
watch(year, () => {
  selectedId.value = '';
  months.value = [];
  loadMonths();
});
watch(selectedId, id => {
  const selected = months.value.find(m => m.id === id);
  if (selected && tab.value === 'tutup') {
    bookMonth.value = selected.code.slice(3);
    wsPeriod.value = selected.id;
    ws.value = null;
  }
  loadDetail();
});
watch([wsUnit, wsPeriod], () => tab.value === 'lajur' && loadWorksheet());

onMounted(async () => {
  try {
    const res = await api.get<any>('/master/overview');
    units.value = res.data?.businessUnits ?? [];
    coa.value = res.data?.chartOfAccounts ?? [];
    periods.value = res.data?.fiscalPeriods ?? [];
    restore();
  } catch {
    // Data master hanya untuk filter dan form.
  }
  await loadMonths();
  if (tab.value === 'lajur') await loadWorksheet();
});
</script>

<template>
  <div class="sk-page report-view dx-fade-in">
    <div class="report-heading">
      <div class="report-intro">
        <i class="pi pi-calendar" aria-hidden="true"></i>
        <div>
          <h1>Tutup Buku</h1>
          <p>Periksa syarat penutupan bulan sebelum Manajer Keuangan mengunci periode.</p>
        </div>
      </div>
      <div class="sk-tabs" role="tablist" aria-label="Siklus akuntansi">
        <button type="button" role="tab" :aria-selected="tab === 'tutup'" :class="{ active: tab === 'tutup' }" @click="tab = 'tutup'">Tutup Buku Bulanan</button>
        <button type="button" role="tab" :aria-selected="tab === 'lajur'" :class="{ active: tab === 'lajur' }" @click="tab = 'lajur'">Neraca Lajur</button>
      </div>
    </div>

    <StepHint />
    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
    <AlertBanner v-if="okMsg" variant="success" title="Berhasil" :message="okMsg" @dismiss="okMsg = ''" />

    <!-- ============================================ Tutup buku bulanan -->
    <template v-if="tab === 'tutup'">
      <section class="sk-card">
        <div class="sk-row-head">
          <h2>Bulan Buku {{ year }}</h2>
          <select v-model.number="year" class="form-input sk-year" aria-label="Tahun buku">
            <option v-for="y in new Set([year, thisYear + 1, thisYear, thisYear - 1, thisYear - 2])" :key="y" :value="y">{{ y }}</option>
          </select>
        </div>
        <div v-if="loadingMonths" class="sk-months"><span v-for="i in 12" :key="i" class="dx-skel sk-month-skel"></span></div>
        <div v-else-if="!months.length" class="sk-empty">Belum ada periode bulanan untuk tahun {{ year }}. Periode dibuat di Data Master.</div>
        <div v-else class="sk-months" role="listbox" aria-label="Pilih bulan">
          <button
            v-for="m in months"
            :key="m.id"
            type="button"
            role="option"
            class="sk-month"
            :class="[statusOf(m).cls, { active: m.id === selectedId }]"
            :aria-selected="m.id === selectedId"
            @click="selectedId = m.id"
          >
            <strong>{{ monthShort(m.startDate) }}</strong>
            <span class="sk-dot"></span>
            <small>{{ statusOf(m).label }}</small>
          </button>
        </div>
      </section>

      <div v-if="loadingDetail && !detail" class="dx-skel" style="height: 280px; border-radius: 12px"></div>
      <section v-else-if="detail" class="sk-grid">
        <div class="sk-card">
          <div class="sk-row-head">
            <div>
              <h2>{{ monthLong(detail.startDate) }}</h2>
              <p class="sk-muted">{{ pDate(detail.startDate) }} s.d. {{ pDate(detail.endDate) }}</p>
            </div>
            <span class="sk-chip" :class="statusOf(detail).cls">{{ statusOf(detail).label }}</span>
          </div>

          <div v-if="detail.status === 'CLOSED'" class="sk-state closed">
            Ditutup {{ detail.closedByName }} pada {{ dt(detail.closedAt) }}. Laporan keuangan bulan ini sudah final.
            <span v-if="detail.closeNote">Catatan: {{ detail.closeNote }}</span>
          </div>
          <div v-else-if="detail.status === 'LOCKED'" class="sk-state locked">
            Bulan ini dikunci sejak data awal, jadi jurnal baru ditolak. Manajer Keuangan tetap bisa menutupnya kalau daftar cek sudah hijau.
          </div>
          <div v-else-if="detail.reopenReason" class="sk-state returned">Dibuka kembali: {{ detail.reopenReason }}</div>
          <div v-else class="sk-state open">Laporan keuangan bulan ini masih sementara sampai bulan ditutup.</div>

          <strong class="progress-label">{{ progress }}% pemeriksaan selesai · {{ requiredLeft }} syarat wajib tersisa</strong>
          <div class="sk-progress" :aria-label="`Kelengkapan ${progress}%`"><span :style="{ width: `${progress}%` }"></span></div>
          <ol class="sk-checks">
            <li v-for="c in [...detail.checks].sort((a,b) => Number(a.ok) - Number(b.ok))" :key="c.key" :class="c.ok ? 'ok' : c.required ? 'bad' : 'warn'">
              <span class="sk-icon" aria-hidden="true">
                <svg v-if="c.ok" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M5 12l5 5 9-11" /></svg>
                <svg v-else-if="c.required" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 6l12 12M18 6L6 18" /></svg>
                <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M12 7v6M12 17h.01" /></svg>
              </span>
              <div>
                <strong>{{ c.label }} <em v-if="!c.required">peringatan</em></strong>
                <p>{{ c.detail }}</p>
              </div>
              <router-link v-if="c.link && !c.ok" :to="c.link" class="sk-link">Buka</router-link>
            </li>
          </ol>

          <div v-if="detail.can.close" class="sk-decide">
            <label for="sk-note">Catatan tutup buku (opsional)</label>
            <textarea id="sk-note" v-model="closeNote" class="form-input sk-textarea" rows="2" placeholder="Contoh: sudah dicek bersama Bendahara"></textarea>
            <div class="sk-actions">
              <button
                type="button"
                class="pill-btn-navy"
                :disabled="busy || !detail.ready"
                @click="act('tutup', { note: closeNote || undefined }, 'Bulan ditutup. Penyusutan sudah dicatat dan laporan keuangan bulan ini final.')"
              >
                Tutup buku {{ monthLong(detail.startDate) }}
              </button>
              <span v-if="!detail.ready" class="sk-muted">{{ requiredLeft }} syarat wajib belum terpenuhi</span>
            </div>
          </div>
          <p v-else-if="detail.status !== 'CLOSED'" class="sk-muted">Bulan ini ditutup oleh Manajer Keuangan.</p>

          <div v-if="detail.can.reopen" class="sk-decide">
            <button v-if="!showReopen" type="button" class="pill-btn-soft" @click="showReopen = true">Buka kembali bulan ini</button>
            <template v-else>
              <label for="sk-reason">Alasan membuka kembali</label>
              <textarea id="sk-reason" v-model="reopenReason" class="form-input sk-textarea" rows="2" placeholder="Contoh: ada salah catat pembayaran vendor"></textarea>
              <div class="sk-actions">
                <button type="button" class="pill-btn-soft" @click="showReopen = false">Batal</button>
                <button type="button" class="pill-btn-navy" :disabled="busy || reopenReason.trim().length < 10" @click="act('buka', { reason: reopenReason }, 'Bulan dibuka kembali. Jurnal koreksi bisa ditambahkan.')">Buka kembali</button>
              </div>
            </template>
          </div>
        </div>

        <div class="sk-card">
          <div class="sk-row-head">
            <div>
              <h2>Penyesuaian dan Koreksi</h2>
              <p class="sk-muted">Penyusutan dicatat otomatis saat tutup buku. Jurnal koreksi hanya untuk salah catat, dibuat Manajer Keuangan.</p>
            </div>
            <div class="sk-actions">
              <button type="button" class="pill-btn-soft" @click="openWorksheetFor(detail)">Neraca lajur</button>
              <button v-if="detail.can.correct && !showForm" type="button" class="pill-btn-navy" @click="openForm">Buat jurnal koreksi</button>
            </div>
          </div>

          <form v-if="showForm" class="sk-form" @submit.prevent="submitAdjustment">
            <div class="sk-form-row">
              <label>Jenis
                <select v-model="form.adjustmentType" class="form-input">
                  <option v-for="(label, key) in detail.adjustmentTypes" :key="key" :value="key">{{ label }}</option>
                </select>
              </label>
              <label>Tanggal
                <input v-model="form.entryDate" type="date" class="form-input" :min="detail.startDate.slice(0, 10)" :max="detail.endDate.slice(0, 10)" required />
              </label>
              <label>Unit
                <select v-model="form.businessUnitId" class="form-input" required>
                  <option v-for="u in units" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
                </select>
              </label>
            </div>
            <label>Keterangan
              <input v-model="form.description" class="form-input" maxlength="300" placeholder="Contoh: pembayaran PGD-0012 salah akun beban" required />
            </label>
            <table class="sk-lines">
              <thead><tr><th>Akun</th><th class="num">Debit</th><th class="num">Kredit</th><th></th></tr></thead>
              <tbody>
                <tr v-for="(l, i) in form.lines" :key="i">
                  <td>
                    <select v-model="l.accountCode" class="form-input" aria-label="Akun">
                      <option value="">Pilih akun</option>
                      <option v-for="a in activeCoa" :key="a.code" :value="a.code">{{ $unit(a) }}</option>
                    </select>
                  </td>
                  <td><input v-model.number="l.debit" type="number" min="0" step="0.01" class="form-input num" aria-label="Debit" @input="l.debit && (l.credit = null)" /></td>
                  <td><input v-model.number="l.credit" type="number" min="0" step="0.01" class="form-input num" aria-label="Kredit" @input="l.credit && (l.debit = null)" /></td>
                  <td><button v-if="form.lines.length > 2" type="button" class="sk-x" aria-label="Hapus baris" @click="form.lines.splice(i, 1)">×</button></td>
                </tr>
              </tbody>
              <tfoot>
                <tr>
                  <td><button type="button" class="sk-add" @click="form.lines.push({ accountCode: '', debit: null, credit: null })">+ Tambah baris</button></td>
                  <td class="num">{{ formatRupiah(formDebit) }}</td>
                  <td class="num">{{ formatRupiah(formCredit) }}</td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
            <p v-if="formError" class="sk-err">{{ formError }}</p>
            <div class="sk-actions">
              <button type="button" class="pill-btn-soft" @click="showForm = false">Batal</button>
              <button type="submit" class="pill-btn-navy" :disabled="busy || !formBalanced">Simpan jurnal koreksi</button>
            </div>
          </form>

          <div v-if="!detail.corrections.length && !showForm" class="sk-empty">
            Belum ada penyesuaian atau koreksi di bulan ini. Kalau tidak ada salah catat, bagian ini memang kosong.
          </div>
          <article v-for="a in detail.corrections" :key="a.id" class="sk-adj">
            <header>
              <div>
                <strong>{{ (a.adjustmentType && detail.adjustmentTypes[a.adjustmentType]?.split(' (')[0]) ?? a.adjustmentType }}</strong>
                <span>{{ a.journalNumber }} · {{ fmtDate(a.entryDate) }} · {{ $unit(a.unit) }} · {{ a.createdByName }}</span>
              </div>
              <strong class="sk-amt">{{ formatRupiah(a.amount) }}</strong>
            </header>
            <p>{{ a.description }}</p>
            <table class="sk-lines compact">
              <tbody>
                <tr v-for="(l, i) in a.lines" :key="i">
                  <td :class="{ indent: l.credit > 0 }">{{ l.accountCode }} · {{ l.accountName }}</td>
                  <td class="num">{{ acc(l.debit) }}</td>
                  <td class="num">{{ acc(l.credit) }}</td>
                </tr>
              </tbody>
            </table>
          </article>
        </div>
      </section>
    </template>

    <!-- ============================================ Neraca lajur -->
    <section v-else class="sk-card">
      <div class="sk-row-head">
        <div class="sk-filters">
          <select v-model="wsUnit" class="form-input sk-select" aria-label="Unit bisnis">
            <option value="">Konsolidasi semua unit</option>
            <option v-for="u in units" :key="u.id" :value="u.id">{{ $unit(u) }}</option>
          </select>
          <select v-model="wsPeriod" class="form-input sk-select" aria-label="Periode">
            <option value="">Seluruh periode</option>
            <option v-for="p in periodOptions" :key="p.id" :value="p.id">{{ periodOption(p) }}</option>
          </select>
        </div>
        <button type="button" class="pill-btn-navy" :disabled="loadingWs || !ws?.rows.length" @click="worksheetPdf">Unduh PDF</button>
      </div>

      <div class="sk-sheet-head">
        <div class="sk-org">PMO UTama</div>
        <h2>Neraca Lajur</h2>
        <p>{{ wsUnitLabel }}<br />{{ wsPeriodLabel }}</p>
        <p class="sk-unit-note">(Dalam Rupiah)</p>
      </div>

      <div v-if="loadingWs" class="dx-skel" style="height: 240px; border-radius: 10px"></div>
      <div v-else-if="!ws?.rows.length" class="sk-empty">Belum ada jurnal sampai periode ini.</div>
      <div v-else class="sk-ws-wrap">
        <table class="sk-ws">
          <thead>
            <tr>
              <th rowspan="2" class="code">Kode</th>
              <th rowspan="2">Nama Akun</th>
              <th colspan="2">Neraca Saldo</th>
              <th colspan="2" class="adj">Penyesuaian</th>
              <th colspan="2">NS Disesuaikan</th>
              <th colspan="2">Laporan Aktivitas</th>
              <th colspan="2">Posisi Keuangan</th>
            </tr>
            <tr>
              <template v-for="i in 5" :key="i"><th class="num" :class="{ adj: i === 2 }">Debit</th><th class="num" :class="{ adj: i === 2 }">Kredit</th></template>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in ws.rows" :key="r.code">
              <td class="code">{{ r.code }}</td>
              <td class="name">{{ r.name }}</td>
              <td v-for="k in COLS" :key="k" class="num" :class="{ adj: k.startsWith('adj') && !k.startsWith('adjusted') }">{{ acc(r[k]) }}</td>
            </tr>
            <tr class="surplus">
              <td></td>
              <td>{{ sx >= 0 ? 'Surplus tahun berjalan' : 'Defisit tahun berjalan' }}</td>
              <td colspan="6"></td>
              <td class="num">{{ sx >= 0 ? acc(sx) : '' }}</td>
              <td class="num">{{ sx < 0 ? acc(-sx) : '' }}</td>
              <td class="num">{{ sx < 0 ? acc(-sx) : '' }}</td>
              <td class="num">{{ sx >= 0 ? acc(sx) : '' }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td></td>
              <td>Jumlah</td>
              <td class="num">{{ acc(ws.totals.tbDebit) }}</td>
              <td class="num">{{ acc(ws.totals.tbCredit) }}</td>
              <td class="num adj">{{ acc(ws.totals.adjDebit) }}</td>
              <td class="num adj">{{ acc(ws.totals.adjCredit) }}</td>
              <td class="num">{{ acc(ws.totals.adjustedDebit) }}</td>
              <td class="num">{{ acc(ws.totals.adjustedCredit) }}</td>
              <td class="num">{{ acc(finalAct[0]) }}</td>
              <td class="num">{{ acc(finalAct[1]) }}</td>
              <td class="num">{{ acc(finalPos[0]) }}</td>
              <td class="num">{{ acc(finalPos[1]) }}</td>
            </tr>
          </tfoot>
        </table>
        <p class="sk-note" :class="ws.balanced.adjusted && ws.balanced.final ? 'ok' : 'bad'">
          {{ ws.balanced.adjusted && ws.balanced.final ? 'Neraca lajur seimbang di setiap pasang kolom.' : 'Neraca lajur tidak seimbang. Periksa jurnal di Buku Besar.' }}
        </p>
        <p class="sk-foot">Saldo awal termasuk penyesuaian bulan sebelumnya. Akun pendapatan dan beban dihitung sejak awal tahun buku karena jurnal penutup tahunan belum dibuat.</p>
      </div>
    </section>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.sk-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.sk-tabs { display: inline-flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 10px; }
.sk-tabs button { height: 32px; padding: 0 14px; border: none; border-radius: 7px; background: none; font-size: 13px; font-weight: 500; color: #4b5563; cursor: pointer; }
.sk-tabs button.active { background: #fff; color: #034693; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

.sk-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px 20px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); min-width: 0; }
.sk-row-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sk-row-head h2 { margin: 0; font-size: 15px; font-weight: 600; color: #111827; }
.sk-muted { margin: 2px 0 0; font-size: 12.5px; color: #6b7280; }
.sk-muted:empty { display: none; }
.sk-grid { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 16px; align-items: start; }
@media (max-width: 1100px) { .sk-grid { grid-template-columns: 1fr; } }

.form-input { height: 36px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; width: 100%; box-sizing: border-box; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.sk-year { width: 100px; }
.sk-select { width: 240px; }
.sk-filters { display: flex; gap: 8px; flex-wrap: wrap; }

.sk-months { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 8px; }
@media (max-width: 900px) { .sk-months { grid-template-columns: repeat(6, 1fr); } }
.sk-month-skel { height: 64px; border-radius: 10px; }
.sk-month { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 10px 4px; border: 1px solid #e5e7eb; border-radius: 10px; background: #fff; cursor: pointer; font: inherit; }
.sk-month strong { font-size: 13px; color: #111827; text-transform: capitalize; }
.sk-month small { font-size: 10.5px; color: #6b7280; text-align: center; line-height: 1.2; }
.sk-dot { width: 8px; height: 8px; border-radius: 50%; background: #9ca3af; }
.sk-month.open .sk-dot { background: #3b82f6; }
.sk-month.locked .sk-dot { background: #f59e0b; }
.sk-month.closed .sk-dot { background: #10b981; }
.sk-month.closed { background: #f9fafb; }
.sk-month.active { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.18); }

.sk-chip { font-size: 12px; font-weight: 500; padding: 4px 10px; border-radius: 999px; }
.sk-chip.open { background: #eff6ff; color: #1d4ed8; }
.sk-chip.locked { background: #fffbeb; color: #b45309; }
.sk-chip.closed { background: #ecfdf5; color: #047857; }
.sk-state { font-size: 13px; padding: 10px 12px; border-radius: 8px; line-height: 1.5; }
.sk-state span { display: block; }
.sk-state.closed { background: #ecfdf5; color: #065f46; }
.sk-state.locked { background: #fffbeb; color: #92400e; }
.sk-state.returned { background: #fef2f2; color: #991b1b; }
.sk-state.open { background: #eff6ff; color: #1e40af; }

.sk-progress { height: 6px; background: #f3f4f6; border-radius: 999px; overflow: hidden; }
.sk-progress span { display: block; height: 100%; background: #034693; transition: width 0.3s; }
.sk-checks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.sk-checks li { display: flex; align-items: flex-start; gap: 10px; padding: 9px 4px; border-bottom: 1px solid #f3f4f6; }
.sk-checks li > div { flex: 1; }
.sk-checks strong { font-size: 13.5px; font-weight: 500; color: #111827; }
.sk-checks em { font-style: normal; font-size: 11px; color: #b45309; background: #fffbeb; padding: 1px 6px; border-radius: 4px; margin-left: 4px; }
.sk-checks p { margin: 2px 0 0; font-size: 12.5px; color: #6b7280; line-height: 1.45; }
.sk-icon { flex: none; width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; margin-top: 1px; }
.ok .sk-icon { background: #d1fae5; color: #047857; }
.bad .sk-icon { background: #fee2e2; color: #b91c1c; }
.warn .sk-icon { background: #fef3c7; color: #b45309; }
.sk-link { font-size: 12.5px; color: #034693; font-weight: 500; text-decoration: none; white-space: nowrap; }
.sk-link:hover { text-decoration: underline; }

.sk-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sk-decide { display: flex; flex-direction: column; gap: 8px; padding: 12px; background: #f5f8fc; border-radius: 10px; }
.sk-decide label { font-size: 12.5px; font-weight: 500; color: #374151; }
.sk-textarea { height: auto; padding: 8px 10px; resize: vertical; }

.sk-empty { padding: 24px; text-align: center; font-size: 13px; color: #6b7280; line-height: 1.5; }
.sk-form { display: flex; flex-direction: column; gap: 10px; padding: 14px; border: 1px solid #dbe4f0; border-radius: 10px; background: #fafcff; }
.sk-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; color: #374151; font-weight: 500; }
.sk-form-row { display: grid; grid-template-columns: 1.4fr 1fr 1.2fr; gap: 10px; }
.sk-lines { width: 100%; border-collapse: collapse; font-size: 13px; }
.sk-lines th { text-align: left; font-size: 12px; font-weight: 500; color: #6b7280; padding: 4px; }
.sk-lines td { padding: 3px 4px; }
.sk-lines .num { text-align: right; width: 140px; font-variant-numeric: tabular-nums; }
.sk-lines input.num { text-align: right; }
.sk-lines tfoot td { font-weight: 600; padding-top: 8px; }
.sk-lines.compact td { padding: 3px 0; border-bottom: 1px dashed #f0f0f0; color: #374151; }
.sk-lines.compact .indent { padding-left: 24px; }
.sk-x { border: none; background: none; font-size: 18px; color: #9ca3af; cursor: pointer; }
.sk-add { border: none; background: none; color: #034693; font-size: 12.5px; font-weight: 500; cursor: pointer; padding: 0; }
.sk-err { margin: 0; font-size: 12.5px; color: #b91c1c; }
.sk-adj { border: 1px solid #eef0f3; border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
.sk-adj header { display: flex; justify-content: space-between; gap: 10px; }
.sk-adj header strong { display: block; font-size: 13.5px; color: #111827; }
.sk-adj header span { font-size: 12px; color: #6b7280; }
.sk-adj p { margin: 0; font-size: 13px; color: #374151; }
.sk-amt { color: #034693 !important; font-variant-numeric: tabular-nums; white-space: nowrap; }

.sk-sheet-head { text-align: center; padding-bottom: 12px; border-bottom: 1px solid #e5e7eb; }
.sk-org { font-size: 12px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: #034693; }
.sk-sheet-head h2 { margin: 4px 0 6px; font-size: 18px; font-weight: 600; color: #111827; }
.sk-sheet-head p { margin: 0; font-size: 13px; color: #4b5563; line-height: 1.5; }
.sk-unit-note { color: #9ca3af !important; font-size: 12px !important; }
.sk-ws-wrap { overflow-x: auto; }
.sk-ws { width: 100%; border-collapse: collapse; font-size: 12.5px; color: #111827; min-width: 1180px; }
.sk-ws th { padding: 6px 8px; font-size: 11.5px; font-weight: 500; color: #6b7280; background: #f9fafb; border: 1px solid #eef0f3; text-align: center; white-space: nowrap; }
.sk-ws td { padding: 6px 8px; border-bottom: 1px solid #f3f4f6; }
.sk-ws .code { width: 104px; color: #6b7280; font-variant-numeric: tabular-nums; text-align: left; }
.sk-ws .name { min-width: 200px; }
.sk-ws .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sk-ws .adj { background: #fffbeb; }
.sk-ws .surplus td { font-style: italic; color: #374151; }
.sk-ws tfoot td { font-weight: 700; background: #e8f0fa; color: #0b2144; border-top: 1px solid #111827; border-bottom: 3px double #111827; }
.sk-note { margin: 12px 0 0; padding: 8px 12px; border-radius: 8px; font-size: 12.5px; }
.sk-note.ok { background: #ecfdf5; color: #047857; }
.sk-note.bad { background: #fef2f2; color: #b91c1c; }
.sk-foot { margin: 6px 0 0; font-size: 12px; color: #9ca3af; }
</style>
