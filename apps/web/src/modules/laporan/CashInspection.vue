<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '../../services/api';
import ModalDialog from '../../components/ModalDialog.vue';
import type { LpjPackageResponse } from './PaketLpjPage.vue';

const props = defineProps<{ report: LpjPackageResponse; canBank: boolean }>();
const emit = defineEmits<{ saved: [] }>();
const open = ref(false);
const saving = ref(false);
const error = ref('');
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const date = ref(today);
const counts = ref<Record<string, number>>({});
const note = ref('');
const saved = computed(() => props.report.inspection);
const total = computed(() => props.report.denominations.reduce((sum, d) => sum + d.value * counts.value[d.key], 0));
const closing = computed(() => Number(props.report.cashOnly?.closing));
const difference = computed(() => Math.round((total.value - closing.value) * 100) / 100);
const rupiah = (value: number) => value.toLocaleString('id-ID', { style: 'currency', currency: 'IDR' });

function edit() {
  date.value = saved.value?.inspectedOn ?? today;
  counts.value = Object.fromEntries(props.report.denominations.map(d =>
    [d.key, saved.value?.items.find(item => item.key === d.key)?.quantity ?? 0]));
  note.value = saved.value?.note ?? '';
  error.value = '';
  open.value = true;
}

async function save() {
  if (saving.value) return;
  saving.value = true;
  try {
    await api.put('/accounting/lpj/inspection', {
      month: props.report.month, inspectedOn: date.value, counts: counts.value,
      note: note.value, revision: saved.value?.revision ?? 0,
    });
    open.value = false;
    emit('saved');
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Pemeriksaan gagal disimpan.';
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <section class="inspection">
    <header>
      <h2>Pemeriksaan kas tunai</h2>
      <RouterLink v-if="canBank" to="/laporan/bku?scope=TUNAI">Buku Kas Tunai</RouterLink>
      <button v-if="report.canInspect && report.periodId && report.month <= today.slice(0,7)"
        class="pill-btn-soft" type="button" @click="edit">{{ saved ? 'Ubah pemeriksaan' : 'Hitung kas fisik' }}</button>
    </header>
    <dl>
      <div><dt>Saldo buku tunai</dt><dd>{{ rupiah(closing) }}</dd></div>
      <div><dt>Hasil hitung fisik</dt><dd>{{ saved ? rupiah(Number(saved.total)) : 'Belum diperiksa' }}</dd></div>
      <div><dt>Fisik dikurangi buku</dt><dd>{{ saved ? rupiah(Number(saved.difference)) : '—' }}</dd></div>
    </dl>
    <p v-if="saved">{{ saved.inspectedOn }} · Dicatat oleh {{ saved.recordedByName }} · {{ saved.note }}</p>
    <ModalDialog :open="open" :title="'Pemeriksaan kas · ' + report.month" max-width="680px" @close="!saving && (open = false)">
      <form @submit.prevent="save">
        <label>Tanggal pemeriksaan<input v-model="date" class="form-input" type="date" required :min="report.month + '-01'" :max="today" /></label>
        <div class="groups">
          <fieldset v-for="unit in ['lembar','keping']" :key="unit">
            <legend>{{ unit === 'lembar' ? 'Uang kertas (lembar)' : 'Uang logam (keping)' }}</legend>
            <label v-for="d in report.denominations.filter(item => item.unit === unit)" :key="d.key">
              Rp {{ d.value.toLocaleString('id-ID') }}
              <input v-model.number="counts[d.key]" :aria-label="d.value + ' ' + unit" class="form-input" required type="number" min="0" max="9999999" step="1" />
            </label>
          </fieldset>
        </div>
        <strong>Kas fisik {{ rupiah(total) }} · Selisih {{ rupiah(difference) }}</strong>
        <label>Catatan {{ difference ? '(wajib untuk selisih)' : '(opsional)' }}
          <textarea v-model.trim="note" class="form-input" maxlength="1000" :required="!!difference"></textarea>
        </label>
        <p v-if="report.latestFinalVersion">Perubahan tersimpan di draf revisi. Arsip final tetap dapat diunduh.</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <button class="pill-btn-navy" :disabled="saving">{{ saving ? 'Menyimpan…' : 'Simpan pemeriksaan' }}</button>
      </form>
    </ModalDialog>
  </section>
</template>
<style scoped>
.inspection { background: white; border: 1px solid var(--line); padding: 18px; border-radius: 16px; font-size: 13px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
h2 { color: var(--ink); font-size: 16px; margin: 0 auto 0 0; }
a { color: #154b87; }
dl, .groups { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); }
dd { margin: 6px 0 0; font-weight: 600; font-size: 16px; }
form, label { display: grid; gap: 10px; font-size: 13px; }
fieldset { min-width: 0; border: 1px solid #dae3ed; border-radius: 12px; }
fieldset label { grid-template-columns: 1fr 45%; align-items: center; margin: 5px 0; }
fieldset input { height: 32px; min-width: 0; }
form button { justify-self: end; }
[role=alert] { color: #b42318; }
</style>
