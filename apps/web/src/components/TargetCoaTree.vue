<script setup lang="ts">
/**
 * Rincian target pendapatan bertingkat: Akun COA > Layanan > Rincian, satu unit sekali tampil.
 * Filter unit dan triwulan supaya tabel muat tanpa scroll ke samping: kolom hanya harga satuan,
 * target setahun, dan tiga bulan dari triwulan yang dipilih.
 * Dipakai di halaman Target Pendapatan (data tersimpan) dan pratinjau upload.
 */
import { ref, computed, watch } from 'vue';
import { formatRupiah } from '../utils/format';
import { unitLook, MONTHS_SHORT, QUARTERS } from '../utils/revenueUnits';
import DxIcon from './DxIcon.vue';

export interface TreeItem { description: string; unitPrice: number | null; annualTarget: number; months: number[]; note: string | null; row?: number }
export interface TreeService { sku: string; name: string; annualTarget: number; months: number[]; items: TreeItem[] }
export interface TreeAccount { code: string; name: string; annualTarget: number; months: number[]; services: TreeService[] }
export interface TreeUnit {
  id: string; code: string; templateCode: string; name: string; annualTarget: number; months: number[]; itemCount: number; accounts: TreeAccount[];
  lastUpload?: { fileName: string | null; at: string } | null;
}

const props = defineProps<{
  units: TreeUnit[];
  totals?: { annualTarget: number; months: number[] };
  showRowNumber?: boolean;
  /** Triwulan awal (1-4). */
  quarter?: number;
}>();

const unitId = ref('');
const quarter = ref(props.quarter ?? 1);
watch(() => props.quarter, (q) => { if (q) quarter.value = q; });
watch(
  () => props.units,
  (list) => {
    if (!list.some((u) => u.id === unitId.value)) unitId.value = list[0]?.id ?? '';
  },
  { immediate: true },
);

const unit = computed(() => props.units.find((u) => u.id === unitId.value) ?? null);
const months = computed(() => QUARTERS[quarter.value - 1].months);

const open = ref(new Set<string>());
/** Awal: akun terbuka, rincian layanan tertutup. */
watch(unit, (u) => { open.value = new Set((u?.accounts ?? []).map((a) => `a:${a.code}`)); }, { immediate: true });
const allKeys = computed(() => (unit.value?.accounts ?? []).flatMap((a) => [`a:${a.code}`, ...a.services.map((s) => `s:${a.code}:${s.sku}`)]));
const allOpen = computed(() => allKeys.value.length > 0 && allKeys.value.every((k) => open.value.has(k)));
function toggleAll() { open.value = allOpen.value ? new Set() : new Set(allKeys.value); }
function toggle(key: string) {
  const next = new Set(open.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  open.value = next;
}

const money = (n: number | null | undefined) => (n ? formatRupiah(n) : '-');
const plain = (n: number | null | undefined) => (n ? n.toLocaleString('id-ID') : '-');
const pick = (arr: number[]) => months.value.map((m) => arr[m - 1] ?? 0);
const quarterSum = (arr: number[]) => pick(arr).reduce((s, v) => s + v, 0);
</script>

<template>
  <div class="ct">
    <div class="ct-bar">
      <div class="ct-units" role="tablist" aria-label="Pilih unit">
        <button
          v-for="u in units"
          :key="u.id"
          type="button"
          role="tab"
          class="ct-unit-chip"
          :class="{ on: u.id === unitId }"
          :aria-selected="u.id === unitId"
          @click="unitId = u.id"
        >
          <span class="ct-chip-ico" :style="{ background: unitLook(u.code).bg, color: unitLook(u.code).color }"><DxIcon :name="unitLook(u.code).icon" :size="15" /></span>
          <span class="ct-chip-txt"><strong>{{ u.templateCode }}</strong><small>{{ formatRupiah(u.annualTarget) }}</small></span>
        </button>
      </div>
      <div class="ct-seg" role="group" aria-label="Triwulan">
        <button v-for="q in QUARTERS" :key="q.q" type="button" :class="{ on: quarter === q.q }" @click="quarter = q.q">{{ q.label }}</button>
      </div>
    </div>

    <div v-if="unit" class="ct-card">
      <div class="ct-head">
        <div class="ct-head-l">
          <span class="ct-head-ico" :style="{ background: unitLook(unit.code).bg, color: unitLook(unit.code).color }"><DxIcon :name="unitLook(unit.code).icon" :size="20" /></span>
          <div>
            <h3>{{ unit.name }}</h3>
            <p>{{ unit.accounts.length }} akun COA · {{ unit.itemCount }} rincian · Target setahun <strong>{{ money(unit.annualTarget) }}</strong></p>
          </div>
        </div>
        <button type="button" class="ct-link" @click="toggleAll">{{ allOpen ? 'Tutup rincian' : 'Buka semua rincian' }}</button>
      </div>

      <table class="ct-table">
        <colgroup>
          <col class="c-name" /><col class="c-num" /><col class="c-num" />
          <col v-for="m in months" :key="m" class="c-num" />
        </colgroup>
        <thead>
          <tr>
            <th>Akun COA / Layanan / Rincian</th>
            <th class="n">Harga Satuan</th>
            <th class="n">Target Setahun</th>
            <th v-for="m in months" :key="m" class="n">{{ MONTHS_SHORT[m - 1] }}</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="a in unit.accounts" :key="a.code">
            <tr class="ct-acc" @click="toggle(`a:${a.code}`)">
              <td>
                <span class="ct-caret" :class="{ open: open.has(`a:${a.code}`) }"><DxIcon name="chevron" :size="14" /></span>
                <span class="ct-code">{{ a.code }}</span>{{ a.name || 'Akun COA' }}
              </td>
              <td></td>
              <td class="n"><strong>{{ money(a.annualTarget) }}</strong></td>
              <td v-for="(v, i) in pick(a.months)" :key="i" class="n">{{ plain(v) }}</td>
            </tr>
            <template v-if="open.has(`a:${a.code}`)">
              <template v-for="s in a.services" :key="s.sku">
                <tr class="ct-svc" @click="toggle(`s:${a.code}:${s.sku}`)">
                  <td class="l1">
                    <span class="ct-caret" :class="{ open: open.has(`s:${a.code}:${s.sku}`) }"><DxIcon name="chevron" :size="13" /></span>
                    <span class="ct-sku">{{ s.sku }}</span>{{ s.name }}
                    <span class="ct-count">{{ s.items.length }} rincian</span>
                  </td>
                  <td></td>
                  <td class="n">{{ money(s.annualTarget) }}</td>
                  <td v-for="(v, i) in pick(s.months)" :key="i" class="n">{{ plain(v) }}</td>
                </tr>
                <template v-if="open.has(`s:${a.code}:${s.sku}`)">
                  <tr v-for="(it, k) in s.items" :key="k" class="ct-item">
                    <td class="l2" :title="it.note || ''">
                      <span v-if="showRowNumber && it.row" class="ct-row">Baris {{ it.row }}</span>{{ it.description }}
                      <div v-if="it.note" class="ct-note">{{ it.note }}</div>
                    </td>
                    <td class="n">{{ money(it.unitPrice) }}</td>
                    <td class="n">{{ money(it.annualTarget) }}</td>
                    <td v-for="(v, i) in pick(it.months)" :key="i" class="n">{{ plain(v) }}</td>
                  </tr>
                </template>
              </template>
            </template>
          </template>
        </tbody>
        <tfoot>
          <tr>
            <th>Total {{ unit.templateCode }} <small>· {{ QUARTERS[quarter - 1].label }} {{ formatRupiah(quarterSum(unit.months)) }}</small></th>
            <th></th>
            <th class="n">{{ money(unit.annualTarget) }}</th>
            <th v-for="(v, i) in pick(unit.months)" :key="i" class="n">{{ plain(v) }}</th>
          </tr>
        </tfoot>
      </table>
    </div>
    <p v-if="totals && units.length > 1" class="ct-grand">
      <DxIcon name="layers" :size="15" /> Total semua unit <strong>{{ money(totals.annualTarget) }}</strong> setahun ·
      {{ QUARTERS[quarter - 1].label }} {{ money(quarterSum(totals.months)) }}
    </p>
  </div>
</template>

<style scoped>
.ct { display: flex; flex-direction: column; gap: 12px; }
.ct-bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.ct-units { display: flex; flex-wrap: wrap; gap: 8px; }
.ct-unit-chip { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px 6px 6px; border: 1px solid #e5e7eb; border-radius: 10px; background: #fff; cursor: pointer; text-align: left; font: inherit; color: #111827; transition: border-color 0.15s, box-shadow 0.15s; }
.ct-unit-chip:hover { border-color: #c7d7f5; }
.ct-unit-chip.on { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.1); }
.ct-chip-ico { width: 30px; height: 30px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; }
.ct-chip-txt { display: flex; flex-direction: column; line-height: 1.2; }
.ct-chip-txt strong { font-size: 12.5px; font-weight: 600; }
.ct-chip-txt small { font-size: 11px; color: #6b7280; font-variant-numeric: tabular-nums; }
.ct-seg { display: inline-flex; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 9px; }
.ct-seg button { height: 28px; padding: 0 12px; border: none; border-radius: 7px; background: transparent; color: #4b5563; font: 500 12.5px inherit; cursor: pointer; }
.ct-seg button.on { background: #fff; color: #0b2144; font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

.ct-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05); }
.ct-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 16px; border-bottom: 1px solid #f3f4f6; flex-wrap: wrap; }
.ct-head-l { display: flex; align-items: center; gap: 12px; min-width: 0; }
.ct-head-ico { width: 40px; height: 40px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.ct-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: #111827; }
.ct-head p { margin: 2px 0 0; font-size: 12px; color: #6b7280; }
.ct-head p strong { color: #111827; }
.ct-link { background: none; border: none; padding: 0; font-size: 12px; font-weight: 500; color: #034693; cursor: pointer; }
.ct-link:hover { text-decoration: underline; }

.ct-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12.5px; }
.c-name { width: 40%; }
.ct-table th, .ct-table td { padding: 9px 12px; border-bottom: 1px solid #f3f4f6; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.ct-table thead th { background: #fafafa; color: #6b7280; font-weight: 500; font-size: 12px; }
.ct-table tfoot th { background: #f8fafc; font-weight: 600; color: #111827; border-top: 1px solid #e5e7eb; }
.ct-table tfoot small { font-weight: 400; color: #6b7280; }
.n { text-align: right !important; font-variant-numeric: tabular-nums; }
.ct-acc { background: #f5f8fd; cursor: pointer; }
.ct-acc td { font-weight: 500; color: #0b2144; }
.ct-svc { cursor: pointer; }
.ct-acc:hover, .ct-svc:hover { background: #eef4fc; }
.ct-item td { color: #4b5563; }
.l1 { padding-left: 30px !important; }
.l2 { padding-left: 54px !important; }
.ct-caret { display: inline-flex; width: 16px; color: #9ca3af; vertical-align: -2px; transition: transform 0.15s; }
.ct-caret.open { transform: rotate(90deg); }
.ct-code { font-family: ui-monospace, monospace; font-size: 11.5px; color: #034693; margin-right: 6px; }
.ct-sku { font-family: ui-monospace, monospace; font-size: 11px; color: #6b7280; margin-right: 6px; }
.ct-count { margin-left: 6px; font-size: 11px; color: #6b7280; background: #f3f4f6; padding: 1px 7px; border-radius: 999px; white-space: nowrap; }
.ct-row { font-size: 11px; color: #6b7280; margin-right: 6px; }
.ct-note { font-size: 11.5px; color: #9ca3af; }
.ct-grand { margin: 0; display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: #4b5563; }
.ct-grand strong { color: #111827; }
@media (max-width: 760px) {
  .c-name { width: 46%; }
  .ct-table { font-size: 11.5px; }
  .ct-table th, .ct-table td { padding: 8px 6px; }
}
</style>
