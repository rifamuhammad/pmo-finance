<script setup lang="ts">
/**
 * Lihat Prognosis satu pos DRAUK, seperti di e-Budgeting UT: prognosis (rencana), realisasi, dan deviasi
 * per bulan dan per triwulan. Persen dihitung terhadap pagu pos. Deviasi = realisasi% dikurangi prognosis%.
 * Realisasi berasal dari pembayaran yang dicatat Bendahara, menurut bulan tanggal bayar.
 */
import { computed } from 'vue';
import { formatRupiah } from '../../utils/format';
import ModalDialog from '../../components/ModalDialog.vue';

export interface PrognosisLine {
  description: string;
  kodeDetil: string | null;
  accountCode: string;
  kelompokPagu: string | null;
  sumberDana: string | null;
  statusBarjas: string | null;
  pagu: number;
  remaining: number;
  triwulan: number[] | null;
  realisasiTriwulan: number[];
  prognosisBulanan: number[] | null;
  realisasiBulanan: number[];
}

const props = defineProps<{ open: boolean; line: PrognosisLine | null; unitName: string; fiscalYear: number }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const TW = ['TW I', 'TW II', 'TW III', 'TW IV'];
const now = new Date();
const currentMonth = computed(() => (props.fiscalYear === now.getFullYear() ? now.getMonth() : -1));
/** Bulan terakhir yang sudah berjalan (0-11). Tahun lalu: semua; tahun depan: belum ada (-1). */
const lastStarted = computed(() => (props.fiscalYear < now.getFullYear() ? 11 : props.fiscalYear > now.getFullYear() ? -1 : now.getMonth()));

const pct = (v: number) => (props.line && props.line.pagu > 0 ? (v / props.line.pagu) * 100 : 0);
const fmtPct = (v: number) => `${v.toLocaleString('id-ID', { maximumFractionDigits: 1 })}%`;
const fmtDev = (v: number) => `${v > 0 ? '+' : ''}${fmtPct(v)}`;

interface Row {
  key: string;
  label: string;
  isTw: boolean;
  now: boolean;
  /** Periode sudah dimulai, jadi deviasinya sudah bermakna. */
  started: boolean;
  prognosis: number | null;
  realisasi: number;
}
const rows = computed<Row[]>(() => {
  const l = props.line;
  if (!l) return [];
  const out: Row[] = [];
  TW.forEach((t, q) => {
    out.push({
      key: t,
      label: t,
      isTw: true,
      now: currentMonth.value >= q * 3 && currentMonth.value < q * 3 + 3,
      started: lastStarted.value >= q * 3,
      prognosis: l.triwulan ? l.triwulan[q] : null,
      realisasi: l.realisasiTriwulan[q] ?? 0,
    });
    for (let m = q * 3; m < q * 3 + 3; m++) {
      out.push({
        key: BULAN[m],
        label: BULAN[m],
        isTw: false,
        now: m === currentMonth.value,
        started: lastStarted.value >= m,
        prognosis: l.prognosisBulanan ? l.prognosisBulanan[m] : null,
        realisasi: l.realisasiBulanan[m] ?? 0,
      });
    }
  });
  return out;
});
const totalReal = computed(() => (props.line ? props.line.realisasiBulanan.reduce((a, b) => a + b, 0) : 0));
const devClass = (r: Row) => {
  if (r.prognosis === null) return '';
  const d = pct(r.realisasi) - pct(r.prognosis);
  if (d > 0.05) return 'dev-over';
  if (!r.started) return 'dev-future';
  return d < -0.05 ? 'dev-under' : 'dev-ok';
};
</script>

<template>
  <ModalDialog :open="open && !!line" :title="`Prognosis · ${line?.description ?? ''}`" maxWidth="860px" @close="emit('close')">
    <div v-if="line" class="pg-body">
      <div class="pg-meta">
        <span><b>Unit</b> {{ unitName }}</span>
        <span v-if="line.kodeDetil"><b>Kode Detil</b> {{ line.kodeDetil }}</span>
        <span><b>COA</b> {{ line.accountCode || '-' }}</span>
        <span v-if="line.kelompokPagu"><b>Kel. Pagu</b> {{ line.kelompokPagu }}</span>
        <span v-if="line.sumberDana"><b>Sumber Dana</b> {{ line.sumberDana }}</span>
        <span v-if="line.statusBarjas"><b>Status</b> {{ line.statusBarjas }}</span>
      </div>
      <div class="pg-kpis">
        <div><span>Alokasi</span><strong>{{ formatRupiah(line.pagu) }}</strong></div>
        <div><span>Realisasi</span><strong class="real">{{ formatRupiah(totalReal) }}</strong><em>{{ fmtPct(pct(totalReal)) }}</em></div>
        <div><span>Sisa</span><strong>{{ formatRupiah(line.remaining) }}</strong></div>
      </div>

      <p v-if="!line.triwulan" class="pg-note">Pos ini belum punya prognosis karena DRAUK-nya diimpor tanpa kolom prognosis.</p>
      <p v-else-if="!line.prognosisBulanan" class="pg-note">
        File DRAUK hanya berisi Prognosis TW, jadi rincian prognosis per bulan tidak ada. Realisasi per bulan tetap ditampilkan.
      </p>

      <div class="pg-table-wrap">
        <table class="pg-table">
          <thead>
            <tr>
              <th rowspan="2">Periode</th>
              <th class="grp" colspan="2">Prognosis</th>
              <th class="grp" colspan="2">Realisasi</th>
              <th class="num" rowspan="2">Deviasi</th>
            </tr>
            <tr class="sub-head">
              <th class="num">%</th>
              <th class="num">Rp</th>
              <th class="num">%</th>
              <th class="num">Rp</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.key" :class="{ 'tw-row': r.isTw, 'now-row': r.now }">
              <td>
                {{ r.label }}<span v-if="r.now" class="now-tag">{{ r.isTw ? 'triwulan berjalan' : 'bulan ini' }}</span>
              </td>
              <td class="num pct prog">{{ r.prognosis === null ? '-' : fmtPct(pct(r.prognosis)) }}</td>
              <td class="num prog">{{ r.prognosis === null ? '-' : formatRupiah(r.prognosis) }}</td>
              <td class="num pct real">{{ fmtPct(pct(r.realisasi)) }}</td>
              <td class="num real">{{ formatRupiah(r.realisasi) }}</td>
              <td class="num" :class="devClass(r)">{{ r.prognosis === null ? '-' : fmtDev(pct(r.realisasi) - pct(r.prognosis)) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="pg-foot">
        Persen dihitung terhadap alokasi pos. Deviasi = realisasi% dikurangi prognosis%. Merah berarti realisasi melebihi rencana,
        kuning berarti realisasi masih di bawah rencana pada periode yang sudah berjalan.
      </p>
    </div>
  </ModalDialog>
</template>

<style scoped>
.pg-body { display: flex; flex-direction: column; gap: 14px; }
.pg-meta { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 12.5px; color: #374151; }
.pg-meta b { font-weight: 500; color: #6b7280; margin-right: 4px; }
.pg-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.pg-kpis > div { display: flex; flex-direction: column; gap: 2px; padding: 10px 14px; border-radius: 10px; background: #f3f6fb; }
.pg-kpis span { font-size: 12px; color: #6b7280; }
.pg-kpis strong { font-size: 15px; font-weight: 600; color: #111827; font-variant-numeric: tabular-nums; }
.pg-kpis strong.real { color: #047857; }
.pg-kpis em { font-style: normal; font-size: 12px; color: #6b7280; }
.pg-note { margin: 0; padding: 9px 12px; border-radius: 8px; background: #fffbeb; color: #92400e; font-size: 12.5px; }
.pg-table-wrap { max-height: 460px; overflow: auto; border: 1px solid #eef0f3; border-radius: 10px; }
.pg-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.pg-table th { position: sticky; top: 0; z-index: 1; background: #fafbfc; text-align: left; font-weight: 500; font-size: 12px; color: #6b7280; padding: 8px 12px; border-bottom: 1px solid #eef0f3; }
.pg-table td { padding: 7px 12px; border-bottom: 1px solid #f3f4f6; color: #111827; white-space: nowrap; }
.pg-table td:first-child { padding-left: 28px; }
.pg-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.pg-table .pct { width: 70px; color: #6b7280; }
.pg-table .prog { color: #1d4ed8; }
.pg-table .real { color: #047857; }
.pg-table .pct.prog, .pg-table .pct.real { opacity: 0.8; }
.tw-row td { background: #f5f8fd; font-weight: 600; }
.tw-row td:first-child { padding-left: 12px; }
.now-row td { box-shadow: inset 3px 0 0 #034693; }
.now-tag { margin-left: 8px; padding: 1px 7px; border-radius: 999px; background: #034693; color: #ffffff; font-size: 10.5px; font-weight: 500; }
.pg-table .dev-over { color: #b91c1c; font-weight: 600; }
.pg-table .dev-under { color: #b45309; }
.pg-table .dev-ok { color: #047857; }
.pg-table .dev-future { color: #9ca3af; }
.pg-table th.grp { text-align: center; border-bottom: none; padding-bottom: 2px; }
.pg-table .sub-head th { top: 27px; padding-top: 2px; font-size: 11px; }
.pg-foot { margin: 0; font-size: 12px; color: #6b7280; line-height: 1.5; }
@media (max-width: 640px) {
  .pg-kpis { grid-template-columns: 1fr; }
}
</style>
