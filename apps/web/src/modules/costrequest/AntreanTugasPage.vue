<script setup lang="ts">
/**
 * FIN-55: Antrean Tugas modul Pengeluaran.
 * Berisi pekerjaan yang menunggu user ini di alur baru: pengajuan, pengadaan, pembayaran, block grant, alokasi,
 * dan perjalanan dinas.
 * Menggantikan Inbox Approval lama (PR, SPJ, kasir) di sidebar Pengeluaran.
 */
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { api, ApiClientError } from '../../services/api';
import { formatRupiah, formatRupiahCompact } from '../../utils/format';
import AlertBanner from '../../components/AlertBanner.vue';
import { KIND_LABEL, CR_STAGE_TOTAL, ago, stageOf, waited, type Task } from './taskTypes';

const auth = useAuthStore();
const router = useRouter();
const tasks = ref<Task[]>([]);
const loading = ref(true);
const errorMsg = ref('');
const kind = ref<'' | Task['kind']>('');

const kinds = computed(() => (Object.keys(KIND_LABEL) as Task['kind'][]).map((k) => ({ key: k, label: KIND_LABEL[k], count: tasks.value.filter((t) => t.kind === k).length })).filter((k) => k.count));
const shown = computed(() => tasks.value.filter((t) => !kind.value || t.kind === kind.value));
const total = computed(() => shown.value.reduce((s, t) => s + t.amount, 0));
// Dokumen yang baru diproses user ini lalu muncul lagi di tahap berikutnya (Super Admin menjalankan semua tahap).
const reappeared = computed(() => tasks.value.filter((t) => t.lastStep?.byMe).length);
const oldest = computed(() => (tasks.value.length ? waited(tasks.value.reduce((a, t) => (t.since < a ? t.since : a), tasks.value[0].since)) : '-'));

async function load() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.get<{ tasks: Task[]; count: number }>('/pengeluaran/antrean');
    tasks.value = res.data?.tasks ?? [];
    auth.pengeluaranTaskCount = res.data?.count ?? 0;
  } catch (err) {
    errorMsg.value = err instanceof ApiClientError ? err.message : 'Gagal memuat antrean tugas.';
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="at-page dx-fade-in">
    <div class="at-top">
      <div>
        <h1 class="at-title">Antrean Tugas</h1>
        <p class="at-subtitle">Pekerjaan yang menunggu Anda di alur Pengeluaran, urut dari yang paling lama menunggu. Klik satu baris untuk langsung mengerjakannya.</p>
      </div>
      <button type="button" class="pill-btn-soft" :disabled="loading" @click="load">Muat Ulang</button>
    </div>

    <AlertBanner v-if="errorMsg" variant="danger" title="Gagal" :message="errorMsg" @dismiss="errorMsg = ''" />
    <p v-if="reappeared" class="at-note">
      {{ reappeared }} dokumen di bawah sudah Anda proses di tahap sebelumnya, lalu masuk lagi karena tahap berikutnya juga bisa Anda kerjakan.
      Lihat kolom Posisi untuk tahap yang sekarang.
    </p>

    <section class="kpi-metric-row dx-stagger" aria-label="Ringkasan antrean">
      <article class="dropx-kpi-card kpi-grad-navy">
        <div class="kpi-top-row"><span class="kpi-label">Tugas Menunggu</span></div>
        <strong class="kpi-value">{{ tasks.length }}</strong>
        <span class="kpi-foot">Semua jenis tugas</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-amber">
        <div class="kpi-top-row"><span class="kpi-label">Paling Lama Menunggu</span></div>
        <strong class="kpi-value">{{ oldest }}</strong>
        <span class="kpi-foot">Sejak terakhir berubah status</span>
      </article>
      <article class="dropx-kpi-card kpi-grad-ocean">
        <div class="kpi-top-row"><span class="kpi-label">Nilai Dokumen</span></div>
        <strong class="kpi-value" :title="formatRupiah(total)">{{ formatRupiahCompact(total) }}</strong>
        <span class="kpi-foot">{{ kind ? KIND_LABEL[kind] : 'Semua tugas yang tampil' }}</span>
      </article>
    </section>

    <section class="at-card">
      <div v-if="kinds.length > 1" class="at-tabs" role="tablist" aria-label="Jenis tugas">
        <button type="button" role="tab" :class="{ active: !kind }" :aria-selected="!kind" @click="kind = ''">Semua <span>{{ tasks.length }}</span></button>
        <button v-for="k in kinds" :key="k.key" type="button" role="tab" :class="{ active: kind === k.key }" :aria-selected="kind === k.key" @click="kind = k.key">{{ k.label }} <span>{{ k.count }}</span></button>
      </div>

      <div v-if="loading" class="dx-skel-table" aria-busy="true"><div v-for="i in 4" :key="i" class="dx-skel-row"><span class="dx-skel"></span><span class="dx-skel"></span><span class="dx-skel"></span></div></div>
      <div v-else-if="!shown.length" class="at-empty">
        <strong>Tidak ada tugas yang menunggu Anda.</strong>
        <span>Tugas baru muncul di sini saat ada pengajuan, pengadaan, pembayaran, block grant, alokasi, atau perjalanan dinas yang perlu Anda tindak lanjuti.</span>
      </div>
      <div v-else class="at-table-wrap">
        <table class="at-table">
          <thead>
            <tr>
              <th>Dokumen</th>
              <th>Jenis</th>
              <th>Posisi</th>
              <th>Yang perlu dilakukan</th>
              <th>Unit</th>
              <th class="num">Nilai</th>
              <th class="num">Menunggu</th>
              <th class="act"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="t in shown" :key="t.kind + t.id" tabindex="0" @click="router.push(t.link)" @keydown.enter="router.push(t.link)">
              <td><strong class="doc">{{ t.docNumber }}</strong><span class="sub">{{ t.title }}</span></td>
              <td>{{ KIND_LABEL[t.kind] }}</td>
              <td class="pos">
                <span class="stage-tag" :class="`kind-${t.kind.toLowerCase()}`">{{ stageOf(t).label }}</span>
                <span v-if="stageOf(t).step" class="stage-step" :aria-label="`Tahap ${stageOf(t).step} dari ${CR_STAGE_TOTAL}`">
                  <i v-for="n in CR_STAGE_TOTAL" :key="n" :class="{ done: n < stageOf(t).step!, now: n === stageOf(t).step }"></i>
                </span>
              </td>
              <td>
                <span class="todo">{{ t.action }}</span>
                <span v-if="t.lastStep" class="last" :class="{ mine: t.lastStep.byMe }">
                  Terakhir: {{ t.lastStep.label }} oleh {{ t.lastStep.byMe ? 'Anda' : t.lastStep.actorName }}, {{ ago(t.lastStep.at) }}
                </span>
              </td>
              <td>{{ t.unit ?? 'PMO' }}</td>
              <!-- Perjalanan dinas yang rinciannya belum disusun belum punya nilai. -->
              <td class="num">{{ t.amount ? formatRupiah(t.amount) : '-' }}</td>
              <td class="num">{{ waited(t.since) }}</td>
              <td class="act"><span class="go">Buka</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped src="../../assets/dropx-kit.css"></style>
<style scoped>
.at-page { width: 100%; max-width: 1440px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; padding-bottom: 28px; }
.at-top { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
.at-top > div { flex: 1; min-width: 240px; }
.at-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #111827; letter-spacing: -0.025em; }
.at-subtitle { margin: 2px 0 0; font-size: 14px; color: #6b7280; line-height: 1.45; max-width: 720px; }
.kpi-metric-row { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.at-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04); }
.at-tabs { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 4px; background: #f3f4f6; border-radius: 10px; align-self: flex-start; }
.at-tabs button { height: 32px; padding: 0 12px; border: none; border-radius: 7px; background: none; font-size: 13px; font-weight: 500; color: #4b5563; cursor: pointer; }
.at-tabs button span { margin-left: 4px; font-size: 11.5px; color: #9ca3af; }
.at-tabs button.active { background: #fff; color: #034693; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }
.at-empty { padding: 36px 20px; text-align: center; display: flex; flex-direction: column; gap: 6px; font-size: 13.5px; color: #6b7280; }
.at-empty strong { color: #111827; font-size: 14.5px; }
.at-table-wrap { overflow-x: auto; }
.at-table { width: 100%; border-collapse: collapse; font-size: 13.5px; color: #111827; }
.at-table th { padding: 9px 12px; font-size: 12px; font-weight: 500; color: #6b7280; text-align: left; background: #f9fafb; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.at-table td { padding: 11px 12px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
.at-table tbody tr { cursor: pointer; }
.at-table tbody tr:hover td, .at-table tbody tr:focus-visible td { background: #f5f8fc; }
.at-table tbody tr:focus-visible { outline: 2px solid #034693; outline-offset: -2px; }
.at-table .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.at-table .act { width: 1%; text-align: right; }
.doc { color: #034693; font-variant-numeric: tabular-nums; }
.sub { display: block; margin-top: 2px; font-size: 12px; color: #9ca3af; }
.at-note { margin: 0; padding: 10px 14px; border: 1px solid #c7d7ee; border-radius: 10px; background: #f3f6fb; font-size: 13px; color: #1f2937; line-height: 1.5; }
.pos { white-space: nowrap; }
.stage-tag { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-size: 12px; font-weight: 500; background: #fffbeb; color: #b45309; }
.stage-tag.kind-block_grant { background: #eff6ff; color: #034693; }
.stage-tag.kind-alokasi { background: #ecfdf5; color: #047857; }
.stage-step { display: flex; gap: 3px; margin-top: 7px; }
.stage-step i { width: 12px; height: 4px; border-radius: 2px; background: #e5e7eb; }
.stage-step i.done { background: #10b981; }
.stage-step i.now { background: #f59e0b; }
.todo { display: block; }
.last { display: block; margin-top: 3px; font-size: 12px; color: #6b7280; }
.last.mine { color: #047857; }
.go { font-size: 12.5px; font-weight: 500; color: #034693; }
@media (max-width: 900px) { .kpi-metric-row { grid-template-columns: 1fr; } }
</style>
