<script setup lang="ts">
/**
 * Rincian target pendapatan bertingkat: Unit > Akun COA > Layanan > Rincian.
 * Dipakai di halaman Target Pendapatan (data tersimpan) dan pratinjau upload.
 */
import { ref, computed, watch } from 'vue';
import { formatRupiah } from '../utils/format';

export interface TreeItem { description: string; unitPrice: number | null; annualTarget: number; months: number[]; note: string | null; row?: number }
export interface TreeService { sku: string; name: string; annualTarget: number; months: number[]; items: TreeItem[] }
export interface TreeAccount { code: string; name: string; annualTarget: number; months: number[]; services: TreeService[] }
export interface TreeUnit {
  id: string; code: string; templateCode: string; name: string; annualTarget: number; months: number[]; itemCount: number; accounts: TreeAccount[];
  lastUpload?: { fileName: string | null; at: string } | null;
}

const props = defineProps<{ units: TreeUnit[]; totals?: { annualTarget: number; months: number[] }; showRowNumber?: boolean }>();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const open = ref(new Set<string>());

const allKeys = computed(() => {
  const keys: string[] = [];
  for (const u of props.units) {
    keys.push(`u:${u.id}`);
    for (const a of u.accounts) {
      keys.push(`a:${u.id}:${a.code}`);
      for (const s of a.services) keys.push(`s:${u.id}:${a.code}:${s.sku}`);
    }
  }
  return keys;
});

/** Awal: unit dan akun terbuka, rincian per layanan tertutup. */
function expandDefault() {
  open.value = new Set(allKeys.value.filter((k) => !k.startsWith('s:')));
}
watch(() => props.units, expandDefault, { immediate: true });

const allOpen = computed(() => allKeys.value.every((k) => open.value.has(k)));
function toggleAll() {
  open.value = allOpen.value ? new Set() : new Set(allKeys.value);
}
function toggle(key: string) {
  const next = new Set(open.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  open.value = next;
}

const money = (n: number | null | undefined) => (n ? formatRupiah(n) : '-');
const short = (n: number) => (n ? n.toLocaleString('id-ID') : '-');
</script>

<template>
  <div class="ct">
    <div class="ct-bar">
      <button type="button" class="btn btn-sm" @click="toggleAll">{{ allOpen ? 'Tutup semua' : 'Buka semua rincian' }}</button>
    </div>
    <div class="ct-wrap">
      <table class="ct-table">
        <thead>
          <tr>
            <th class="ct-name">Unit / Akun COA / Layanan / Rincian</th>
            <th class="ct-num">Harga Satuan</th>
            <th class="ct-num">Target Setahun</th>
            <th v-for="m in MONTHS" :key="m" class="ct-num ct-m">{{ m }}</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="u in units" :key="u.id">
            <tr class="ct-unit" @click="toggle(`u:${u.id}`)">
              <td class="ct-name">
                <span class="ct-caret">{{ open.has(`u:${u.id}`) ? '▾' : '▸' }}</span>
                <strong>{{ u.templateCode }}</strong> · {{ u.name }}
                <span class="ct-count">{{ u.itemCount }} rincian</span>
              </td>
              <td></td>
              <td class="ct-num"><strong>{{ money(u.annualTarget) }}</strong></td>
              <td v-for="(v, i) in u.months" :key="i" class="ct-num ct-m">{{ short(v) }}</td>
            </tr>
            <template v-if="open.has(`u:${u.id}`)">
              <template v-for="a in u.accounts" :key="a.code">
                <tr class="ct-acc" @click="toggle(`a:${u.id}:${a.code}`)">
                  <td class="ct-name ct-l1">
                    <span class="ct-caret">{{ open.has(`a:${u.id}:${a.code}`) ? '▾' : '▸' }}</span>
                    <span class="ct-code">{{ a.code }}</span> {{ a.name || 'Akun COA' }}
                  </td>
                  <td></td>
                  <td class="ct-num"><strong>{{ money(a.annualTarget) }}</strong></td>
                  <td v-for="(v, i) in a.months" :key="i" class="ct-num ct-m">{{ short(v) }}</td>
                </tr>
                <template v-if="open.has(`a:${u.id}:${a.code}`)">
                  <template v-for="s in a.services" :key="s.sku">
                    <tr class="ct-svc" @click="toggle(`s:${u.id}:${a.code}:${s.sku}`)">
                      <td class="ct-name ct-l2">
                        <span class="ct-caret">{{ open.has(`s:${u.id}:${a.code}:${s.sku}`) ? '▾' : '▸' }}</span>
                        <span class="ct-code">{{ s.sku }}</span> {{ s.name }}
                        <span class="ct-count">{{ s.items.length }}</span>
                      </td>
                      <td></td>
                      <td class="ct-num">{{ money(s.annualTarget) }}</td>
                      <td v-for="(v, i) in s.months" :key="i" class="ct-num ct-m">{{ short(v) }}</td>
                    </tr>
                    <template v-if="open.has(`s:${u.id}:${a.code}:${s.sku}`)">
                      <tr v-for="(it, k) in s.items" :key="k" class="ct-item">
                        <td class="ct-name ct-l3" :title="it.note || ''">
                          <span v-if="showRowNumber && it.row" class="ct-row">Baris {{ it.row }}</span>
                          {{ it.description }}
                          <div v-if="it.note" class="ct-note">{{ it.note }}</div>
                        </td>
                        <td class="ct-num">{{ money(it.unitPrice) }}</td>
                        <td class="ct-num">{{ money(it.annualTarget) }}</td>
                        <td v-for="(v, i) in it.months" :key="i" class="ct-num ct-m">{{ short(v) }}</td>
                      </tr>
                    </template>
                  </template>
                </template>
              </template>
            </template>
          </template>
        </tbody>
        <tfoot v-if="totals">
          <tr>
            <th class="ct-name">Total semua unit</th>
            <th></th>
            <th class="ct-num">{{ money(totals.annualTarget) }}</th>
            <th v-for="(v, i) in totals.months" :key="i" class="ct-num ct-m">{{ short(v) }}</th>
          </tr>
        </tfoot>
      </table>
    </div>
  </div>
</template>

<style scoped>
.ct { display: flex; flex-direction: column; gap: 8px; }
.ct-bar { display: flex; justify-content: flex-end; }
.ct-wrap { overflow-x: auto; border: 1px solid #e2e8f0; border-radius: 10px; background: #fff; }
.ct-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
.ct-table th, .ct-table td { padding: 7px 10px; border-bottom: 1px solid #f1f5f9; text-align: left; white-space: nowrap; }
.ct-table thead th { background: #f8fafc; color: #475569; font-weight: 600; position: sticky; top: 0; }
.ct-table tfoot th { background: #eef2ff; }
.ct-name { min-width: 360px; max-width: 460px; white-space: normal !important; position: sticky; left: 0; background: inherit; }
.ct-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.ct-m { min-width: 92px; color: #334155; }
.ct-unit { background: #e8effc; cursor: pointer; }
.ct-acc { background: #f4f7fd; cursor: pointer; }
.ct-svc { background: #fff; cursor: pointer; }
.ct-svc:hover, .ct-acc:hover, .ct-unit:hover { filter: brightness(0.98); }
.ct-item { background: #fff; color: #475569; }
.ct-l1 { padding-left: 24px !important; font-weight: 600; }
.ct-l2 { padding-left: 44px !important; }
.ct-l3 { padding-left: 74px !important; }
.ct-caret { display: inline-block; width: 14px; color: #64748b; }
.ct-code { font-family: ui-monospace, monospace; font-size: 0.78rem; color: #1e3a8a; margin-right: 4px; }
.ct-count { margin-left: 6px; font-size: 0.72rem; color: #64748b; background: #f1f5f9; padding: 1px 6px; border-radius: 999px; font-weight: 400; }
.ct-row { font-size: 0.72rem; color: #64748b; margin-right: 6px; }
.ct-note { font-size: 0.74rem; color: #94a3b8; }
.btn-sm { padding: 4px 10px; font-size: 0.8rem; }
</style>
