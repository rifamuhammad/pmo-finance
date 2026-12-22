<script setup lang="ts">
/**
 * FIN-54 Buku Pajak.
 * Rekap PPh yang dipotong dari vendor per masa pajak dan jenis, beserta status setornya.
 * Bendahara mencatat setor dari sini. Bagian Penerimaan menyusul setelah modul Penerimaan digabung.
 */
import { ref, computed, onMounted, watch } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatDate } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';
import AlertBanner from '../../components/AlertBanner.vue';
import { downloadBukuPajakPdf } from './pajakPdf';

interface Remit { id: string; amount: number; paidAt: string; reference: string; bank: string; createdByName: string }
interface Masa {
  period: string;
  pphType: string;
  pphLabel: string;
  accountCode: string | null;
  count: number;
  dpp: number;
  withheld: number;
  remitted: number;
  outstanding: number;
  status: 'DISETOR' | 'BELUM_DISETOR' | 'SEBAGIAN' | 'LEBIH_SETOR';
  remittances: Remit[];
}
interface Row {
  id: string;
  docNumber: string;
  title: string;
  paidAt: string;
  period: string;
  unit: { code: string; name: string };
  vendor: string;
  npwp: string | null;
  pphType: string;
  pphLabel: string;
  rate: number;
  total: number;
  dpp: number;
  ppn: number;
  pph: number;
  borne?: boolean;
}
interface Data {
  year: number;
  rows: Row[];
  masa: Masa[];
  totals: { withheld: number; remitted: number; outstanding: number; ppn: number; transactions: number };
  canRemit: boolean;
  bankAccounts: { id: string; bankName: string; accountNumberMasked: string }[];
}

const auth = useAuthStore();
const thisYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric' }).format(new Date()));
const year = ref(thisYear);
const years = [thisYear + 1, thisYear, thisYear - 1, thisYear - 2];
const data = ref<Data | null>(null);
const loading = ref(true);
const errorMsg = ref('');
const notice = ref('');
const periodFilter = ref('');
const expanded = ref<string | null>(null);

const STATUS: Record<Masa['status'], { label: string; tone: string }> = {
  DISETOR: { label: 'Sudah disetor', tone: 'ok' },
  BELUM_DISETOR: { label: 'Belum disetor', tone: 'warn' },
  SEBAGIAN: { label: 'Sebagian disetor', tone: 'warn' },
  LEBIH_SETOR: { label: 'Lebih setor', tone: 'bad' },
};

const monthName = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const periods = computed(() => [...new Set((data.value?.rows ?? []).map((r) => r.period))].sort());
const rows = computed(() => (data.value?.rows ?? []).filter((r) => !periodFilter.value || r.period === periodFilter.value));

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<Data>(`/buku-pajak?year=${year.value}`);
    data.value = res.data ?? null;
    if (periodFilter.value && !periods.value.includes(periodFilter.value)) periodFilter.value = '';
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat Buku Pajak.';
  } finally {
    loading.value = false;
  }
}

// ---------------- Setor ----------------
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const setorOpen = ref(false);
const setorTarget = ref<Masa | null>(null);
const setorForm = ref({ paidAt: '', reference: '', bankAccountId: '' });
const setorError = ref('');
const busy = ref(false);

function openSetor(m: Masa) {
  setorTarget.value = m;
  setorForm.value = { paidAt: today(), reference: '', bankAccountId: data.value?.bankAccounts[0]?.id ?? '' };
  setorError.value = '';
  setorOpen.value = true;
}

async function saveSetor() {
  if (!setorTarget.value) return;
  setorError.value = '';
  busy.value = true;
  try {
    await api.post('/buku-pajak/setor', { period: setorTarget.value.period, pphType: setorTarget.value.pphType, ...setorForm.value, reference: setorForm.value.reference.trim() });
    notice.value = `Setor ${setorTarget.value.pphLabel} masa ${monthName(setorTarget.value.period)} sebesar ${formatRupiah(setorTarget.value.outstanding)} tercatat dan sudah dijurnal.`;
    setorOpen.value = false;
    await load();
  } catch (err) {
    setorError.value = err instanceof ApiClientError ? err.message : 'Gagal mencatat setor.';
  } finally {
    busy.value = false;
  }
}

// ---------------- Unduh ----------------
function csvCell(v: unknown) {
  const s = String(v ?? '');
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function downloadCsv() {
  if (!data.value) return;
  const head = ['Masa', 'Tanggal Bayar', 'No. Pengadaan', 'Unit', 'Vendor', 'NPWP', 'Jenis PPh', 'DPP', 'Tarif (%)', 'PPh Dipotong', 'PPN'];
  const body = rows.value.map((r) => [monthName(r.period), formatDate(r.paidAt), r.docNumber, r.unit.code, r.vendor, r.npwp ?? '', r.pphLabel, r.dpp, r.rate, r.pph, r.ppn]);
  const csv = '﻿' + [head, ...body].map((l) => l.map(csvCell).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `Buku-Pajak-Pengeluaran-${year.value}${periodFilter.value ? `-${periodFilter.value}` : ''}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadPdf() {
  if (!data.value) return;
  downloadBukuPajakPdf(
    { year: year.value, masa: data.value.masa.filter((m) => !periodFilter.value || m.period === periodFilter.value), rows: rows.value, monthName, printedBy: auth.user?.fullName ?? 'Pengguna' },
    `Buku-Pajak-Pengeluaran-${year.value}${periodFilter.value ? `-${periodFilter.value}` : ''}.pdf`
  );
}

watch(year, load);
onMounted(load);
</script>

<template>
  <div class="bp-page dx-fade-in">
    <div class="bp-top">
      <div>
        <h1 class="bp-title">Buku Pajak</h1>
        <p class="bp-subtitle">PPh yang dipotong dari vendor saat Bendahara membayar pengadaan, direkap per masa pajak beserta status setornya ke kas negara.</p>
      </div>
      <div class="bp-actions">
        <label class="sr-only" for="bp-year">Tahun pajak</label>
        <select id="bp-year" v-model.number="year" class="form-input bp-year">
          <option v-for="y in years" :key="y" :value="y">Tahun {{ y }}</option>
        </select>
        <button type="button" class="pill-btn-soft" :disabled="!data || !data.rows.length" @click="downloadCsv">Unduh Excel</button>
        <button type="button" class="pill-btn-navy" :disabled="!data || !data.masa.length" @click="downloadPdf">Unduh PDF</button>
      </div>
    </div>

    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
    <AlertBanner v-if="notice" variant="success" title="Berhasil" :message="notice" @dismiss="notice = ''" />

    <div v-if="loading && !data" class="kpi-metric-row" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="dx-skel dx-skel-kpi"></div>
    </div>
    <section v-else-if="data" class="kpi-metric-row dx-stagger" aria-label="Ringkasan pajak">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row">
          <span class="kpi-label">PPh Dipotong {{ data.year }}</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M9 15l6-6"/><circle cx="9.5" cy="9.5" r="0.5"/><circle cx="14.5" cy="14.5" r="0.5"/></svg></span>
        </div>
        <strong class="kpi-value">{{ formatRupiah(data.totals.withheld) }}</strong>
        <span class="kpi-foot">Dari {{ data.totals.transactions }} pembayaran vendor</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-emerald">
        <div class="kpi-top-row">
          <span class="kpi-label">Sudah Disetor</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M20 6L9 17l-5-5"/></svg></span>
        </div>
        <strong class="kpi-value">{{ formatRupiah(data.totals.remitted) }}</strong>
        <span class="kpi-foot">Tercatat dengan NTPN dan sudah dijurnal</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row">
          <span class="kpi-label">Belum Disetor</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span>
        </div>
        <strong class="kpi-value">{{ formatRupiah(data.totals.outstanding) }}</strong>
        <span class="kpi-foot">Masih tercatat sebagai Utang PPh</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row">
          <span class="kpi-label">PPN atas Pengadaan</span>
          <span class="kpi-icon-box" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/></svg></span>
        </div>
        <strong class="kpi-value">{{ formatRupiah(data.totals.ppn) }}</strong>
        <span class="kpi-foot">Dibayar ke vendor, dicatat sebagai beban</span>
      </article>
    </section>

    <section class="bp-card">
      <div class="bp-card-head">
        <div>
          <h2>Rekap per Masa Pajak</h2>
          <p>Setor dilakukan per masa dan jenis PPh. Nominal setor otomatis sebesar sisa yang belum disetor.</p>
        </div>
      </div>
      <div v-if="loading" class="dx-skel-table" aria-busy="true"><div v-for="i in 4" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div></div>
      <div v-else-if="!data?.masa.length" class="bp-empty">Belum ada PPh yang dipotong di tahun {{ year }}. PPh tercatat saat Bendahara membayar pengadaan yang dikenai PPh.</div>
      <div v-else class="bp-table-wrap">
        <table class="bp-table">
          <thead>
            <tr>
              <th>Masa Pajak</th>
              <th>Jenis PPh</th>
              <th class="num">Transaksi</th>
              <th class="num">DPP</th>
              <th class="num">PPh Dipotong</th>
              <th class="num">Disetor</th>
              <th class="num">Sisa</th>
              <th>Status</th>
              <th class="act"></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="m in data.masa" :key="m.period + m.pphType">
              <tr class="masa-row" :class="{ open: expanded === m.period + m.pphType }" @click="expanded = expanded === m.period + m.pphType ? null : m.period + m.pphType">
                <td><strong>{{ monthName(m.period) }}</strong></td>
                <td>{{ m.pphLabel }}<span class="sub">{{ m.accountCode }}</span></td>
                <td class="num">{{ m.count }}</td>
                <td class="num">{{ formatRupiah(m.dpp) }}</td>
                <td class="num">{{ formatRupiah(m.withheld) }}</td>
                <td class="num">{{ formatRupiah(m.remitted) }}</td>
                <td class="num" :class="{ warn: m.outstanding > 0 }"><strong>{{ formatRupiah(m.outstanding) }}</strong></td>
                <td><span class="tag" :class="`tone-${STATUS[m.status].tone}`">{{ STATUS[m.status].label }}</span></td>
                <td class="act">
                  <button v-if="data.canRemit && m.outstanding > 0" type="button" class="pill-btn-navy sm" @click.stop="openSetor(m)">Catat Setor</button>
                </td>
              </tr>
              <tr v-if="expanded === m.period + m.pphType" class="masa-detail">
                <td colspan="9">
                  <p v-if="!m.remittances.length" class="sub">Belum ada setor untuk masa ini.</p>
                  <ul v-else>
                    <li v-for="t in m.remittances" :key="t.id">
                      <strong>{{ formatRupiah(t.amount) }}</strong> disetor {{ formatDate(t.paidAt) }} dari {{ t.bank }}, NTPN <code>{{ t.reference }}</code>, dicatat {{ t.createdByName }}
                    </li>
                  </ul>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </section>

    <section class="bp-card">
      <div class="bp-card-head">
        <div>
          <h2>Rincian Pemotongan</h2>
          <p>Bahan membuat bukti potong di e-Bupot: vendor, NPWP, DPP, tarif, dan PPh tiap pembayaran.</p>
        </div>
        <select v-model="periodFilter" class="form-input bp-filter" aria-label="Filter masa pajak">
          <option value="">Semua masa</option>
          <option v-for="p in periods" :key="p" :value="p">{{ monthName(p) }}</option>
        </select>
      </div>
      <div v-if="!loading && !rows.length" class="bp-empty">Tidak ada pemotongan di masa ini.</div>
      <div v-else-if="!loading" class="bp-table-wrap">
        <table class="bp-table">
          <thead>
            <tr>
              <th>Tanggal Bayar</th>
              <th>Pengadaan</th>
              <th>Vendor</th>
              <th>Jenis</th>
              <th class="num">DPP</th>
              <th class="num">Tarif</th>
              <th class="num">PPh</th>
              <th class="num">PPN</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.id">
              <td>{{ formatDate(r.paidAt) }}</td>
              <td><strong class="doc">{{ r.docNumber }}</strong><span class="sub">{{ $unit(r.unit) }} · {{ r.title }}</span></td>
              <td>{{ r.vendor }}<span class="sub">NPWP {{ r.npwp ?? 'belum diisi' }}</span></td>
              <td>{{ r.pphLabel }}<span v-if="r.borne" class="sub borne">Ditanggung PMO</span></td>
              <td class="num">{{ formatRupiah(r.dpp) }}</td>
              <td class="num">{{ r.rate.toLocaleString('id-ID') }}%</td>
              <td class="num"><strong>{{ formatRupiah(r.pph) }}</strong></td>
              <td class="num">{{ formatRupiah(r.ppn) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <p class="bp-foot">Pajak dari modul Penerimaan (PPN keluaran dan PPh yang dipotong pelanggan) akan tampil di sini setelah modul Penerimaan digabung.</p>

    <ModalDialog :open="setorOpen" title="Catat Setor PPh" maxWidth="560px" @close="setorOpen = false">
      <form v-if="setorTarget" class="modal-body" @submit.prevent="saveSetor">
        <AlertBanner v-if="setorError" variant="danger" title="Belum bisa disimpan" :message="setorError" @dismiss="setorError = ''" />
        <div class="setor-sum">
          <div><span class="sub">Masa pajak</span><strong>{{ monthName(setorTarget.period) }}</strong></div>
          <div><span class="sub">Jenis</span><strong>{{ setorTarget.pphLabel }}</strong></div>
          <div><span class="sub">Nominal setor</span><strong>{{ formatRupiah(setorTarget.outstanding) }}</strong></div>
        </div>
        <div class="field">
          <label class="form-label" for="st-date">Tanggal setor</label>
          <input id="st-date" v-model="setorForm.paidAt" class="form-input" type="date" :max="today()" required />
        </div>
        <div class="field">
          <label class="form-label" for="st-ref">NTPN atau nomor bukti setor</label>
          <input id="st-ref" v-model="setorForm.reference" class="form-input" maxlength="60" required placeholder="16 karakter NTPN dari bukti penerimaan negara" />
        </div>
        <div class="field">
          <label class="form-label" for="st-bank">Dibayar dari rekening</label>
          <select id="st-bank" v-model="setorForm.bankAccountId" class="form-input" required>
            <option v-for="b in data?.bankAccounts ?? []" :key="b.id" :value="b.id">{{ b.bankName }} {{ b.accountNumberMasked }}</option>
          </select>
        </div>
        <p class="note">Jurnal otomatis: debit {{ setorTarget.pphLabel }} ({{ setorTarget.accountCode }}), kredit rekening bank yang dipilih.</p>
        <div class="modal-footer">
          <button type="button" class="pill-btn-soft" :disabled="busy" @click="setorOpen = false">Batal</button>
          <button type="submit" class="pill-btn-navy" :disabled="busy">{{ busy ? 'Menyimpan...' : 'Simpan Setor' }}</button>
        </div>
      </form>
    </ModalDialog>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.bp-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.bp-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.bp-top > div:first-child { flex: 1; min-width: 240px; }
.bp-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.bp-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 720px; }
.bp-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.bp-year { width: 130px; }

.bp-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.bp-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.bp-card-head h2 { margin: 0; font-size: 15px; font-weight: 600; color: #111827; }
.bp-card-head p { margin: 2px 0 0; font-size: 13px; color: #6b7280; }
.bp-filter { width: 200px; height: 36px; }
.bp-empty { padding: 28px; text-align: center; font-size: 13.5px; color: #6b7280; }

.bp-table-wrap { overflow-x: auto; }
.bp-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.bp-table th { padding: 9px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; background: #f9fafb; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.bp-table td { padding: 10px 12px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.bp-table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.bp-table .num.warn { color: #b45309; }
.bp-table .act { width: 1%; white-space: nowrap; text-align: right; }
.sub { display: block; font-size: 12px; color: #9ca3af; margin-top: 2px; }
.doc { font-variant-numeric: tabular-nums; color: #034693; }
.masa-row { cursor: pointer; }
.sub.borne { color: #b45309; font-weight: 500; }
.masa-row:hover td, .masa-row.open td { background: #f9fafb; }
.masa-detail td { background: #f9fafb; padding-top: 0; }
.masa-detail ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: #374151; }
.masa-detail code { font-size: 12px; background: #eef2f7; padding: 1px 5px; border-radius: 4px; }

.tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap; }
.tone-ok { background: #ecfdf5; color: #047857; }
.tone-warn { background: #fffbeb; color: #b45309; }
.tone-bad { background: #fef2f2; color: #b91c1c; }
.pill-btn-navy.sm { height: 30px; padding: 0 12px; font-size: 12.5px; }

.bp-foot { margin: 0; font-size: 12.5px; color: #9ca3af; }

.modal-body { display: flex; flex-direction: column; gap: 14px; }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; }
.field { display: flex; flex-direction: column; gap: 5px; }
.form-label { font-size: 13px; font-weight: 500; color: #374151; }
.form-input { height: 38px; padding: 0 10px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 13.5px; color: #111827; background: #fff; outline: none; width: 100%; }
.form-input:focus { border-color: #034693; box-shadow: 0 0 0 2px rgba(3, 70, 147, 0.2); }
.bp-year, .bp-filter { width: auto; min-width: 130px; }
.setor-sum { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; padding: 12px 14px; border-radius: 10px; background: #f5f8fc; }
.setor-sum strong { font-size: 14px; color: #111827; }
.note { margin: 0; font-size: 12.5px; color: #6b7280; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border: 0; }
</style>
