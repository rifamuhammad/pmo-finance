<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useAuthStore } from "../stores/auth";
import { apiFetch } from "../services/api";
import { formatRupiah } from "../utils/format";
import StateBanner from "./StateBanner.vue";
import DxIcon from "./DxIcon.vue";
import { unitLook, achievementTone } from "../utils/revenueUnits";

/**
 * Dashboard Penerimaan per role:
 * - GM PMO, Bendahara: semua unit, realisasi vs target, rekonsiliasi, komposisi, piutang.
 * - Manajer Keuangan: fokus piutang (umur, daftar penagihan, pengingat), realisasi ringkas.
 * - Manajer Unit: unit sendiri, rincian per layanan, tindakan unit.
 */
type Period = "MONTHLY" | "QUARTERLY" | "YEARLY";
type RevType = "" | "EKSTERNAL" | "INTERNAL_UT";

const auth = useAuthStore();
const loading = ref(true);
const errorMsg = ref("");
const d = ref<any>(null);

const now = new Date(Date.now() + 7 * 3600 * 1000);
const period = ref<Period>("MONTHLY");
const monthValue = ref(now.toISOString().slice(0, 7));
const yearValue = ref(now.getUTCFullYear());
const quarterValue = ref(Math.floor(now.getUTCMonth() / 3) + 1);
const unitId = ref("");
const revType = ref<RevType>("");
const unitOptions = ref<Array<{ id: string; code: string; name: string }>>([]);

const roleCode = computed(() => auth.user?.roleCode ?? "");
const isFinanceManager = computed(() => roleCode.value === "FINANCE_MANAGER");
const isTreasurer = computed(() => roleCode.value === "BENDAHARA");
const isGm = computed(() => roleCode.value === "GM_PMO");
const unitScoped = computed(() => Boolean(d.value?.scope?.unitScoped));

const anchorDate = computed(() => {
  if (period.value === "MONTHLY") return `${monthValue.value}-01`;
  if (period.value === "QUARTERLY")
    return `${yearValue.value}-${String((quarterValue.value - 1) * 3 + 1).padStart(2, "0")}-01`;
  return `${yearValue.value}-01-01`;
});
const yearOptions = computed(() => {
  const y = now.getUTCFullYear();
  return [y - 2, y - 1, y, y + 1];
});

const title = computed(() => {
  if (unitScoped.value)
    return `Ringkasan Pendapatan Unit ${d.value?.scope?.unitCode ?? ""}`.trim();
  if (isFinanceManager.value) return "Pemantauan Piutang";
  return "Ringkasan Pendapatan";
});
const subtitle = computed(() => {
  if (unitScoped.value)
    return "Hanya data unit Anda. Realisasi dari pendapatan Final.";
  if (isFinanceManager.value)
    return "Piutang semua unit, umur tagihan, dan pengingat penagihan.";
  return "Semua unit. Realisasi dari pendapatan Final, dibanding target.";
});

const num = (v: unknown) => Number(v ?? 0) || 0;
function short(v: unknown): string {
  const n = num(v);
  const abs = Math.abs(n);
  if (abs >= 1e9)
    return `Rp ${(n / 1e9).toLocaleString("id-ID", { maximumFractionDigits: 2 })} M`;
  if (abs >= 1e6)
    return `Rp ${(n / 1e6).toLocaleString("id-ID", { maximumFractionDigits: 1 })} jt`;
  return formatRupiah(n);
}
const pctText = (p: number | null | undefined) =>
  p == null ? "–" : `${Math.round(p)}%`;
function pctTone(p: number | null | undefined) {
  if (p == null) return "muted";
  if (p >= 80) return "good";
  if (p >= 60) return "warn";
  return "bad";
}

async function load() {
  loading.value = !d.value;
  errorMsg.value = "";
  try {
    const params = new URLSearchParams({
      period: period.value,
      date: anchorDate.value,
    });
    if (unitId.value) params.set("businessUnitId", unitId.value);
    if (revType.value) params.set("revenueType", revType.value);
    const res = await apiFetch(`/revenue/dashboard?${params.toString()}`);
    d.value = res.data;
    if (!unitId.value && !res.data.scope.unitScoped) {
      unitOptions.value = res.data.perUnit.map((u: any) => ({
        id: u.unitId,
        code: u.unitCode,
        name: u.unitName,
      }));
    }
  } catch (err: any) {
    errorMsg.value = err?.message || "Gagal memuat dashboard.";
  } finally {
    loading.value = false;
  }
}
watch([period, monthValue, yearValue, quarterValue, unitId, revType], load);
onMounted(load);

/* 1. Kartu */
const totals = computed(() => d.value?.totals ?? {});
const achievement = computed<number | null>(
  () => totals.value?.achievement ?? null,
);
const targetTotal = computed(() => num(totals.value?.target));
const remaining = computed(() =>
  Math.max(0, targetTotal.value - num(totals.value?.total)),
);
const recv = computed(() => d.value?.receivables ?? {});
const recon = computed(() => d.value?.reconciliation ?? {});

/* 2. Grafik per bulan */
const chart = computed(() => {
  const rows: any[] = d.value?.monthly ?? [];
  const max =
    Math.max(
      1,
      ...rows.map((r) => Math.max(num(r.realization), num(r.target))),
    ) * 1.08;
  return rows.map((r) => {
    const real = num(r.realization);
    const target = r.target == null ? null : num(r.target);
    return {
      label: r.label,
      real,
      target,
      realPct: (real / max) * 100,
      targetPct: target == null ? null : (target / max) * 100,
      hit: target != null && target > 0 && real >= target,
    };
  });
});

/* 3. Per unit / rincian */
const perUnit = computed<any[]>(() => d.value?.perUnit ?? []);
const rincian = computed<any[]>(() => d.value?.rincian ?? []);
const rincianTotal = computed(() =>
  rincian.value.reduce((s, r) => s + num(r.amount), 0),
);

/* Pencapaian target: kartu per unit (target dan realisasi sama dengan Laporan Periodik),
   lalu rincian unit terpilih per Akun COA dan layanan dari rincian upload RAB. */
const svc = computed<any | null>(() => d.value?.serviceTargets ?? null);
const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];
const svcMonths = computed(() => {
  const m = svc.value?.months;
  if (!m) return "";
  return m[0] === m[1]
    ? `${MONTH_SHORT[m[0] - 1]} ${svc.value.year}`
    : `${MONTH_SHORT[m[0] - 1]} s.d. ${MONTH_SHORT[m[1] - 1]} ${svc.value.year}`;
});
const RING = 2 * Math.PI * 26;
const targetCards = computed(() =>
  perUnit.value.map((u) => {
    const p = u.achievement as number | null;
    const t = achievementTone(num(u.target) > 0 ? p : null);
    return {
      ...u,
      look: unitLook(u.unitCode),
      tone: t.tone,
      status: t.label,
      gap: Math.max(0, num(u.target) - num(u.total)),
      dash: `${(Math.min(100, p ?? 0) / 100) * RING} ${RING}`,
    };
  }),
);
const pickedUnit = ref("");
watch(targetCards, (cards) => {
  if (!cards.some((c) => c.unitId === pickedUnit.value))
    pickedUnit.value = cards[0]?.unitId ?? "";
});
const pickedCard = computed(
  () => targetCards.value.find((c) => c.unitId === pickedUnit.value) ?? null,
);
const pickedSvc = computed(
  () =>
    (svc.value?.units ?? []).find((u: any) => u.unitId === pickedUnit.value) ??
    null,
);
const TONE_COLOR: Record<string, string> = {
  ok: "#10b981",
  info: "#034693",
  warn: "#f59e0b",
  bad: "#ef4444",
  muted: "#d1d5db",
};
const toneOf = (p: number | null | undefined) => achievementTone(p).tone;

/* 4. Komposisi */
const typeSplit = computed(() => {
  const ek = num(totals.value?.eksternal);
  const iu = num(totals.value?.internalUt);
  const sum = ek + iu;
  return {
    ek,
    iu,
    ekPct: sum ? (ek / sum) * 100 : 0,
    iuPct: sum ? (iu / sum) * 100 : 0,
  };
});
const SOURCE_COLOR: Record<string, string> = {
  TRANSFER: "#034693",
  QRIS: "#0ea5e9",
  DEBIT: "#a78bfa",
  KREDIT: "#7c3aed",
  TUNAI: "#f59e0b",
  LAINNYA: "#9ca3af",
};
const sources = computed(() => {
  const list: any[] = (d.value?.sources ?? []).filter(
    (s: any) => num(s.amount) > 0,
  );
  const sum = list.reduce((s, x) => s + num(x.amount), 0);
  return list.map((s) => ({
    ...s,
    pct: sum ? (num(s.amount) / sum) * 100 : 0,
    color: SOURCE_COLOR[s.code] ?? "#9ca3af",
  }));
});

/* 5. Piutang */
const AGING_META: Record<
  string,
  { label: string; color: string; bg: string; fg: string }
> = {
  NOT_DUE: {
    label: "Belum jatuh tempo",
    color: "#10b981",
    bg: "#ecfdf5",
    fg: "#047857",
  },
  D1_30: { label: "1–30 hari", color: "#3b82f6", bg: "#eff6ff", fg: "#1d4ed8" },
  D31_60: {
    label: "31–60 hari",
    color: "#f59e0b",
    bg: "#fffbeb",
    fg: "#b45309",
  },
  D61_90: {
    label: "61–90 hari",
    color: "#f97316",
    bg: "#fff7ed",
    fg: "#c2410c",
  },
  D90_PLUS: {
    label: "> 90 hari",
    color: "#ef4444",
    bg: "#fef2f2",
    fg: "#b91c1c",
  },
};
const aging = computed(() => {
  const rows: any[] = recv.value?.aging ?? [];
  const sum = rows.reduce((s, r) => s + num(r.amount), 0);
  return rows.map((r) => ({
    ...r,
    ...AGING_META[r.bucket],
    pct: sum ? (num(r.amount) / sum) * 100 : 0,
  }));
});
const recvPerUnit = computed(() => {
  const rows = perUnit.value.filter((u) => num(u.receivable) > 0);
  const max = Math.max(1, ...rows.map((u) => num(u.receivable)));
  return rows.map((u) => ({
    code: u.unitCode,
    amount: num(u.receivable),
    pct: (num(u.receivable) / max) * 100,
  }));
});

/* Daftar penagihan (Manajer Keuangan) */
type CollectFilter = "ALL" | "OVERDUE" | "DUE_SOON" | "NEVER";
const collectFilter = ref<CollectFilter>("ALL");
/** Jenis piutang: Eksternal ditagih, Internal UT hanya dicatat (tanpa pengingat). */
const collectKind = ref<"ALL" | "EKSTERNAL" | "INTERNAL_UT">("ALL");
const collectList = computed<any[]>(() => {
  let list: any[] = recv.value?.list ?? [];
  if (collectKind.value !== "ALL")
    list = list.filter((r) => r.kind === collectKind.value);
  // Filter jatuh tempo dan pengingat hanya berlaku untuk piutang yang ditagih (Eksternal).
  if (collectFilter.value !== "ALL")
    list = list.filter((r) => r.kind !== "INTERNAL_UT");
  if (collectFilter.value === "OVERDUE")
    return list.filter((r) => r.daysOverdue > 0);
  if (collectFilter.value === "DUE_SOON")
    return list.filter((r) => r.daysOverdue <= 0 && r.daysOverdue >= -7);
  if (collectFilter.value === "NEVER")
    return list.filter((r) => r.daysOverdue > 0 && !r.reminderCount);
  return list;
});
const STAGE_LABEL: Record<string, string> = {
  BELUM_BAYAR: "Belum bayar",
  UANG_MUKA: "Sudah DP",
  TERMIN: "Termin",
};
function dueText(r: any) {
  if (r.daysOverdue > 0) return `lewat ${r.daysOverdue} hari`;
  if (r.daysOverdue === 0) return "jatuh tempo hari ini";
  return `${-r.daysOverdue} hari lagi`;
}
const reminding = ref<string | null>(null);
const remindMsg = ref<{ ok: boolean; text: string } | null>(null);
async function remind(r: any) {
  reminding.value = r.id;
  remindMsg.value = null;
  try {
    const res = await apiFetch<{ recipients: number }>(
      `/revenue/receivables/${r.id}/remind`,
      { method: "POST", body: JSON.stringify({}) },
    );
    remindMsg.value = {
      ok: true,
      text: `Pengingat ${r.docNumber} terkirim ke ${res.data?.recipients ?? 0} orang.`,
    };
    await load();
  } catch (err: any) {
    remindMsg.value = {
      ok: false,
      text: err?.message || "Gagal mengirim pengingat.",
    };
  } finally {
    reminding.value = null;
  }
}

/* 6. Perlu tindakan */
type Action = {
  count: number | string;
  title: string;
  sub: string;
  to: string;
  tone: "red" | "amber" | "blue" | "green";
};
const actions = computed<Action[]>(() => {
  if (!d.value) return [];
  const a = d.value.actions ?? {};
  const out: Action[] = [];
  if (unitScoped.value) {
    if (recon.value.waitingUnitManager)
      out.push({
        count: recon.value.waitingUnitManager,
        title: "Selisih perlu konfirmasi",
        sub: "Selisih Rekonsiliasi",
        to: "/penerimaan/selisih",
        tone: "red",
      });
    if (a.waitInvoice)
      out.push({
        count: a.waitInvoice,
        title: "Belum dilengkapi invoice",
        sub: "Ingatkan Staf Unit",
        to: "/revenue?tab=buku_harian&status=WAIT_INVOICE",
        tone: "amber",
      });
    if (a.returnedToStaff)
      out.push({
        count: a.returnedToStaff,
        title: "Dikembalikan Bendahara",
        sub: "Perlu diperbaiki Staf Unit",
        to: "/revenue?tab=buku_harian&status=DRAFT",
        tone: "blue",
      });
    return out;
  }
  if (isFinanceManager.value) {
    if (recv.value.overdueNeverReminded)
      out.push({
        count: recv.value.overdueNeverReminded,
        title: "Lewat jatuh tempo, belum diingatkan",
        sub: "Kirim pengingat penagihan",
        to: "/penerimaan/laporan?section=aging",
        tone: "red",
      });
    if (recv.value.dueSoonCount)
      out.push({
        count: recv.value.dueSoonCount,
        title: "Jatuh tempo 7 hari lagi",
        sub: short(recv.value.dueSoon),
        to: "/penerimaan/laporan?section=aging",
        tone: "amber",
      });
    // Selisih Rekonsiliasi ditangani Bendahara dan Manager Unit; Manajer Keuangan tidak punya akses ke halamannya.
    return out;
  }
  if (isGm.value) {
    if (a.missingNextMonthTargets?.length)
      out.push({
        count: a.missingNextMonthTargets.length,
        title: "Target bulan depan belum diisi",
        sub: a.missingNextMonthTargets.join(", "),
        to: "/penerimaan/master/target",
        tone: "amber",
      });
    if (a.unitsBelowTarget?.length)
      out.push({
        count: a.unitsBelowTarget.length,
        title: "Unit di bawah 60% target",
        sub: a.unitsBelowTarget.join(", "),
        to: "/penerimaan/laporan/periodik",
        tone: "red",
      });
    if (recon.value.openDiscrepancies)
      out.push({
        count: recon.value.openDiscrepancies,
        title: "Selisih belum selesai",
        sub: "Selisih Rekonsiliasi",
        to: "/penerimaan/selisih",
        tone: "blue",
      });
    return out;
  }
  if (recon.value.belumLengkap)
    out.push({
      count: recon.value.belumLengkap,
      title: "Perlu diperiksa",
      sub: "Verifikasi Pendapatan",
      to: "/penerimaan/verifikasi",
      tone: "amber",
    });
  if (recon.value.cocok)
    out.push({
      count: recon.value.cocok,
      title: "Siap finalisasi",
      sub: "Verifikasi Pendapatan",
      to: "/penerimaan/verifikasi",
      tone: "green",
    });
  if (recon.value.unmatchedBankLines)
    out.push({
      count: recon.value.unmatchedBankLines,
      title: "Mutasi belum dicocokkan",
      sub: "Rekonsiliasi Pendapatan",
      to: "/penerimaan/rekonsiliasi",
      tone: "blue",
    });
  if (recon.value.selisih)
    out.push({
      count: recon.value.selisih,
      title: "Selisih",
      sub: "Menunggu Manajer Unit",
      to: "/penerimaan/selisih",
      tone: "red",
    });
  return out;
});
const showActions = computed(
  () =>
    isTreasurer.value ||
    isGm.value ||
    isFinanceManager.value ||
    unitScoped.value,
);
</script>

<template>
  <div class="pd">
    <!-- 0. Judul + filter -->
    <section class="pd-head">
      <div class="pd-title">
        <span class="pd-crumb">Penerimaan · Dashboard</span>
        <h1>{{ title }}</h1>
        <p>{{ subtitle }}</p>
      </div>
      <div class="pd-filters">
        <div class="seg" role="group" aria-label="Periode">
          <button
            type="button"
            :class="{ on: period === 'MONTHLY' }"
            @click="period = 'MONTHLY'"
          >
            Bulan
          </button>
          <button
            type="button"
            :class="{ on: period === 'QUARTERLY' }"
            @click="period = 'QUARTERLY'"
          >
            Triwulan
          </button>
          <button
            type="button"
            :class="{ on: period === 'YEARLY' }"
            @click="period = 'YEARLY'"
          >
            Tahun
          </button>
        </div>
        <input
          v-if="period === 'MONTHLY'"
          v-model="monthValue"
          type="month"
          class="pill"
          aria-label="Bulan"
        />
        <template v-else>
          <select
            v-if="period === 'QUARTERLY'"
            v-model.number="quarterValue"
            class="pill"
            aria-label="Triwulan"
          >
            <option v-for="q in 4" :key="q" :value="q">Triwulan {{ q }}</option>
          </select>
          <select v-model.number="yearValue" class="pill" aria-label="Tahun">
            <option v-for="y in yearOptions" :key="y" :value="y">
              {{ y }}
            </option>
          </select>
        </template>
        <select
          v-if="!unitScoped && unitOptions.length"
          v-model="unitId"
          class="pill"
          aria-label="Unit"
        >
          <option value="">Semua unit</option>
          <option v-for="u in unitOptions" :key="u.id" :value="u.id">
            {{ $unit(u) }}
          </option>
        </select>
      </div>
    </section>

    <StateBanner
      v-if="loading"
      state="loading"
      title="Memuat Dashboard"
      message="Mengambil data penerimaan..."
    />
    <StateBanner
      v-else-if="errorMsg"
      state="error"
      title="Gagal Memuat"
      :message="errorMsg"
      actionLabel="Coba Lagi"
      @action="load"
    />

    <template v-else-if="d">
      <!-- 1. Kartu -->
      <section v-if="isFinanceManager && !unitScoped" class="kpis">
        <div class="kpi grad-navy">
          <span class="k-ico"><DxIcon name="wallet" /></span>
          <span class="k-lbl">Piutang Terbuka</span>
          <strong>{{ short(recv.total) }}</strong>
          <span class="k-sub"
            >{{ recv.count }} invoice · {{ recv.customerCount }} pelanggan</span
          >
          <span v-if="Number(recv.totalInternal) > 0" class="k-sub"
            >Eksternal {{ short(recv.totalEksternal) }} · Internal UT
            {{ short(recv.totalInternal) }}</span
          >
        </div>
        <div class="kpi grad-red">
          <span class="k-ico"><DxIcon name="alert" /></span>
          <span class="k-lbl">Lewat Jatuh Tempo</span>
          <strong>{{ short(recv.overdue) }}</strong>
          <span class="k-sub"
            >{{ recv.overdueCount }} invoice ·
            {{ recv.overdueNeverReminded }} belum diingatkan</span
          >
        </div>
        <div class="kpi grad-green">
          <span class="k-ico"><DxIcon name="check" /></span>
          <span class="k-lbl">Tertagih {{ d.range.label }}</span>
          <strong>{{ short(recv.collected) }}</strong>
          <span class="k-sub">Pelunasan invoice yang sudah Final</span>
        </div>
        <div class="kpi grad-amber">
          <span class="k-ico"><DxIcon name="clock" /></span>
          <span class="k-lbl">Jatuh Tempo 7 Hari</span>
          <strong>{{ short(recv.dueSoon) }}</strong>
          <span class="k-sub"
            >{{ recv.dueSoonCount }} invoice perlu disiapkan</span
          >
        </div>
      </section>
      <section v-else class="kpis">
        <div class="kpi grad-navy">
          <span class="k-ico"><DxIcon name="wallet" /></span>
          <span class="k-lbl"
            >Realisasi{{ d.showTarget ? " vs Target" : "" }} ·
            {{ d.range.label }}</span
          >
          <strong>{{ short(totals.total) }}</strong>
          <template v-if="d.showTarget && targetTotal > 0">
            <div class="bar-track light">
              <div
                class="bar-fill sky"
                :style="{ width: Math.min(100, achievement ?? 0) + '%' }"
              ></div>
            </div>
            <span class="k-sub"
              >{{ pctText(achievement) }} dari {{ short(targetTotal) }} · sisa
              {{ short(remaining) }}</span
            >
          </template>
          <span v-else-if="d.showTarget" class="k-sub"
            >Target periode ini belum diisi</span
          >
          <span v-else class="k-sub">{{ totals.count }} pendapatan Final</span>
        </div>
        <div class="kpi grad-amber">
          <span class="k-ico"><DxIcon name="clock" /></span>
          <span class="k-lbl">Dalam Proses</span>
          <strong>{{ short(d.inProcess.amount) }}</strong>
          <span class="k-sub">{{ d.inProcess.count }} catatan belum Final</span>
          <span class="k-sub"
            >{{ d.inProcess.waitInvoice }} belum ada invoice ·
            {{ d.inProcess.atTreasurer }} di Bendahara</span
          >
        </div>
        <div class="kpi grad-sky">
          <span class="k-ico"><DxIcon name="file" /></span>
          <span class="k-lbl">Piutang{{ unitScoped ? " Unit" : "" }}</span>
          <strong>{{ short(recv.total) }}</strong>
          <span class="k-sub">{{ recv.count }} invoice belum lunas</span>
          <span v-if="Number(recv.totalInternal) > 0" class="k-sub"
            >termasuk Internal UT {{ short(recv.totalInternal) }}</span
          >
          <span class="k-sub">{{ short(recv.overdue) }} lewat jatuh tempo</span>
        </div>
        <div class="kpi plain">
          <span class="k-ico"><DxIcon name="list" /></span>
          <span class="k-lbl muted"
            >Status Rekonsiliasi{{ unitScoped ? " Unit" : "" }}</span
          >
          <div class="pills">
            <span class="tp green">{{ recon.cocok }} Cocok</span>
            <span class="tp amber">{{ recon.belumLengkap }} Belum Lengkap</span>
            <span class="tp red">{{ recon.selisih }} Selisih</span>
          </div>
          <span class="k-sub muted">
            <template v-if="unitScoped"
              >{{ recon.waitingUnitManager }} selisih menunggu konfirmasi
              Anda</template
            >
            <template v-else-if="recon.unmatchedBankLines != null"
              >{{ recon.unmatchedBankLines }} mutasi belum dicocokkan</template
            >
          </span>
        </div>
      </section>

      <!-- Manajer Keuangan: piutang di depan -->
      <template v-if="isFinanceManager && !unitScoped">
        <section class="row">
          <div class="card grow">
            <div class="card-head">
              <div>
                <h2>Umur Piutang</h2>
                <span>Sisa tagihan menurut lama lewat jatuh tempo</span>
              </div>
            </div>
            <div class="stack-bar big">
              <span
                v-for="a in aging"
                :key="a.bucket"
                :style="{ width: a.pct + '%', background: a.color }"
                :title="`${a.label}: ${short(a.amount)}`"
              ></span>
            </div>
            <div class="aging-grid five">
              <div
                v-for="a in aging"
                :key="a.bucket"
                class="aging"
                :style="{ background: a.bg }"
              >
                <span :style="{ color: a.fg }">{{ a.label }}</span>
                <strong>{{ short(a.amount) }}</strong>
                <small>{{ a.count }} invoice</small>
              </div>
            </div>
          </div>
          <div class="card side">
            <h2>Piutang per Unit</h2>
            <div v-if="!recvPerUnit.length" class="empty">
              Tidak ada piutang terbuka.
            </div>
            <div v-for="u in recvPerUnit" :key="u.code" class="hbar">
              <span class="hb-lbl">{{ $unit(u.code) }}</span>
              <div class="bar-track">
                <div
                  class="bar-fill navy"
                  :style="{ width: u.pct + '%' }"
                ></div>
              </div>
              <span class="hb-val">{{ short(u.amount) }}</span>
            </div>
          </div>
        </section>

        <section class="row">
          <div class="card grow flush">
            <div class="card-head pad">
              <div>
                <h2>Daftar Penagihan</h2>
                <span>Diurutkan dari yang paling lama lewat jatuh tempo</span>
              </div>
              <div class="seg small" role="group" aria-label="Jenis piutang">
                <button type="button" :class="{ on: collectKind === 'ALL' }" @click="collectKind = 'ALL'">Semua</button>
                <button type="button" :class="{ on: collectKind === 'EKSTERNAL' }" @click="collectKind = 'EKSTERNAL'">Eksternal</button>
                <button type="button" :class="{ on: collectKind === 'INTERNAL_UT' }" @click="collectKind = 'INTERNAL_UT'">Internal UT</button>
              </div>
              <div v-if="collectKind !== 'INTERNAL_UT'" class="chips">
                <button
                  type="button"
                  :class="{ on: collectFilter === 'ALL' }"
                  @click="collectFilter = 'ALL'"
                >
                  Semua
                </button>
                <button
                  type="button"
                  :class="{ on: collectFilter === 'OVERDUE' }"
                  @click="collectFilter = 'OVERDUE'"
                >
                  Lewat jatuh tempo
                </button>
                <button
                  type="button"
                  :class="{ on: collectFilter === 'DUE_SOON' }"
                  @click="collectFilter = 'DUE_SOON'"
                >
                  7 hari lagi
                </button>
                <button
                  type="button"
                  :class="{ on: collectFilter === 'NEVER' }"
                  @click="collectFilter = 'NEVER'"
                >
                  Belum diingatkan
                </button>
              </div>
            </div>
            <p
              v-if="remindMsg"
              class="flash"
              :class="remindMsg.ok ? 'ok' : 'err'"
            >
              {{ remindMsg.text }}
            </p>
            <div class="tbl-wrap">
              <table class="t">
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Pelanggan</th>
                    <th>Jatuh Tempo</th>
                    <th class="r">Sisa Tagihan</th>
                    <th>Tahap</th>
                    <th>Pengingat</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!collectList.length">
                    <td colspan="7" class="empty">
                      Tidak ada invoice di filter ini.
                    </td>
                  </tr>
                  <tr v-for="r in collectList" :key="r.id">
                    <td>
                      <span class="doc">{{ r.docNumber }}</span
                      ><span class="unit-tag">{{ $unit(r.unitCode) }}</span
                      ><span v-if="r.kind === 'INTERNAL_UT'" class="unit-tag kind-int">Internal UT</span>
                    </td>
                    <td>{{ r.customerName || "-" }}</td>
                    <td>
                      <div>{{ r.dueDate }}</div>
                      <small
                        :class="
                          r.daysOverdue > 0
                            ? 'txt-red'
                            : r.daysOverdue >= -7
                              ? 'txt-amber'
                              : 'muted'
                        "
                        >{{ dueText(r) }}</small
                      >
                    </td>
                    <td class="r strong">{{ formatRupiah(r.balanceDue) }}</td>
                    <td>
                      <span
                        class="tp"
                        :class="r.stage === 'BELUM_BAYAR' ? 'gray' : 'blue'"
                        >{{ STAGE_LABEL[r.stage] }}</span
                      >
                    </td>
                    <td v-if="r.kind === 'INTERNAL_UT'">
                      <small class="muted">Tidak ditagih</small>
                    </td>
                    <td v-else>
                      <small class="muted">{{
                        r.reminderCount
                          ? `${r.reminderCount}x · ${r.lastRemindedAt?.slice(0, 10)}`
                          : "Belum pernah"
                      }}</small>
                    </td>
                    <td class="r">
                      <button
                        v-if="r.kind !== 'INTERNAL_UT'"
                        type="button"
                        class="mini-btn"
                        :disabled="reminding === r.id"
                        @click="remind(r)"
                      >
                        {{ reminding === r.id ? "Mengirim…" : "Ingatkan" }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div class="side-col">
            <div v-if="showActions" class="card side">
              <h2>Perlu Tindakan</h2>
              <div v-if="!actions.length" class="empty">
                Tidak ada yang perlu ditindaklanjuti.
              </div>
              <component
                :is="a.to ? 'router-link' : 'div'"
                v-for="a in actions"
                :key="a.title"
                :to="a.to || undefined"
                class="act"
                :class="a.tone"
              >
                <span class="act-n">{{ a.count }}</span>
                <span class="act-txt"
                  ><strong>{{ a.title }}</strong
                  ><small>{{ a.sub }}</small></span
                >
              </component>
            </div>
            <div class="card side">
              <h2>Realisasi {{ d.range.label }}</h2>
              <strong class="big-num">{{ short(totals.total) }}</strong>
              <template v-if="d.showTarget && targetTotal > 0">
                <div class="bar-track">
                  <div
                    class="bar-fill navy"
                    :style="{ width: Math.min(100, achievement ?? 0) + '%' }"
                  ></div>
                </div>
                <small class="muted"
                  >{{ pctText(achievement) }} dari target
                  {{ short(targetTotal) }}</small
                >
              </template>
              <router-link to="/penerimaan/laporan/periodik" class="link"
                >Lihat Laporan Periodik</router-link
              >
            </div>
          </div>
        </section>
      </template>

      <!-- 2. Grafik + 6. Perlu tindakan: kolom sejajar dengan 4 kartu di atas. -->
      <section v-if="!isFinanceManager || unitScoped" class="row kpi-aligned">
        <div class="card grow">
          <div class="card-head">
            <div>
              <h2>
                Realisasi{{ d.showTarget ? " vs Target" : "" }}
                {{ unitScoped ? $unit(d.scope.unitCode) : "" }} ·
                {{ d.monthly.length ? anchorDate.slice(0, 4) : "" }}
              </h2>
              <span
                >Batang = realisasi Final<template v-if="d.showTarget"
                  >, garis = target</template
                ></span
              >
            </div>
            <div class="seg small" role="group" aria-label="Jenis pendapatan">
              <button
                type="button"
                :class="{ on: revType === '' }"
                @click="revType = ''"
              >
                Gabungan
              </button>
              <button
                type="button"
                :class="{ on: revType === 'EKSTERNAL' }"
                @click="revType = 'EKSTERNAL'"
              >
                Eksternal
              </button>
              <button
                type="button"
                :class="{ on: revType === 'INTERNAL_UT' }"
                @click="revType = 'INTERNAL_UT'"
              >
                Internal UT
              </button>
            </div>
          </div>
          <div class="chart">
            <div
              v-for="m in chart"
              :key="m.label"
              class="col"
              :title="`${m.label}: ${formatRupiah(m.real)}${m.target != null ? ' / target ' + formatRupiah(m.target) : ''}`"
            >
              <div
                v-if="m.targetPct != null && m.target"
                class="tline"
                :style="{ bottom: m.targetPct + '%' }"
              ></div>
              <div
                class="bar"
                :class="{ hit: m.hit }"
                :style="{ height: m.realPct + '%' }"
              ></div>
            </div>
          </div>
          <div class="chart-lbl">
            <span v-for="m in chart" :key="m.label">{{ m.label }}</span>
          </div>
        </div>
        <div v-if="showActions" class="card side">
          <h2>Perlu Tindakan</h2>
          <div v-if="!actions.length" class="empty">
            Tidak ada yang perlu ditindaklanjuti.
          </div>
          <router-link
            v-for="a in actions"
            :key="a.title"
            :to="a.to"
            class="act"
            :class="a.tone"
          >
            <span class="act-n">{{ a.count }}</span>
            <span class="act-txt"
              ><strong>{{ a.title }}</strong
              ><small>{{ a.sub }}</small></span
            >
          </router-link>
        </div>
      </section>

      <!-- 3. Realisasi vs target per unit: kartu per unit lalu rincian unit terpilih -->
      <section
        v-if="(!isFinanceManager || unitScoped) && targetCards.length"
        class="card tgt"
      >
        <div class="card-head">
          <div>
            <h2 class="h-ico">
              <DxIcon name="target" :size="17" />
              {{
                d.showTarget
                  ? "Realisasi vs Target per Unit"
                  : "Realisasi per Unit"
              }}
              · {{ d.range.label }}
            </h2>
          </div>
          <div v-if="d.showTarget" class="tgt-legend">
            <span><i style="background: #10b981"></i>Tercapai</span>
            <span><i style="background: #034693"></i>≥ 80%</span>
            <span><i style="background: #f59e0b"></i>60–79%</span>
            <span><i style="background: #ef4444"></i>&lt; 60%</span>
          </div>
        </div>

        <div class="tgt-grid">
          <button
            v-for="c in targetCards"
            :key="c.unitId"
            type="button"
            class="tgt-card"
            :class="{
              on: d.showTarget && c.unitId === pickedUnit,
              static: !d.showTarget,
            }"
            @click="pickedUnit = c.unitId"
          >
            <div class="tgt-ring">
              <svg
                width="68"
                height="68"
                viewBox="0 0 68 68"
                aria-hidden="true"
              >
                <circle
                  cx="34"
                  cy="34"
                  r="26"
                  fill="none"
                  stroke="#f1f3f7"
                  stroke-width="7"
                />
                <circle
                  cx="34"
                  cy="34"
                  r="26"
                  fill="none"
                  :stroke="TONE_COLOR[c.tone]"
                  :stroke-opacity="num(c.achievement) > 0 ? 1 : 0"
                  stroke-width="7"
                  stroke-linecap="round"
                  :stroke-dasharray="c.dash"
                  transform="rotate(-90 34 34)"
                />
              </svg>
              <span class="tgt-ring-ico" :style="{ color: c.look.color }"
                ><DxIcon :name="c.look.icon" :size="20"
              /></span>
            </div>
            <div class="tgt-info">
              <div class="tgt-name">
                <strong>{{ $unit(c.unitCode) }}</strong
                ><span
                  v-if="d.showTarget"
                  class="tgt-pct"
                  :class="
                    'txt-' +
                    (c.tone === 'ok'
                      ? 'good'
                      : c.tone === 'info'
                        ? 'navy'
                        : c.tone === 'warn'
                          ? 'warn'
                          : c.tone === 'bad'
                            ? 'bad'
                            : 'muted')
                  "
                  >{{ pctText(c.achievement) }}</span
                >
              </div>
              <div class="tgt-real">
                {{ short(c.total) }}
                <small v-if="d.showTarget">/ {{ short(c.target) }}</small>
              </div>
              <div class="tgt-mix">
                <span><i class="ek"></i>Eks {{ short(c.eksternal) }}</span>
                <span><i class="iu"></i>Int UT {{ short(c.internalUt) }}</span>
                <span v-if="num(c.receivable) > 0" class="recv"
                  >Piutang {{ short(c.receivable) }}</span
                >
              </div>
              <div v-if="d.showTarget" class="tgt-foot">
                <span class="tgt-chip" :class="c.tone">{{ c.status }}</span>
                <small v-if="c.gap > 0" class="muted"
                  >kurang {{ short(c.gap) }}</small
                >
              </div>
            </div>
          </button>
        </div>

        <div v-if="d.showTarget && pickedCard" class="tgt-detail">
          <div class="tgt-detail-head">
            <span
              class="u-ico big"
              :style="{
                background: pickedCard.look.bg,
                color: pickedCard.look.color,
              }"
              ><DxIcon :name="pickedCard.look.icon" :size="20"
            /></span>
            <div>
              <strong>{{ pickedCard.unitName }}</strong>
              <small class="muted"
                >Target per Akun COA dan layanan · {{ svcMonths }}</small
              >
            </div>
          </div>
          <div v-if="!pickedSvc || !pickedSvc.accounts.length" class="empty">
            Belum ada rincian target per layanan untuk unit ini<template
              v-if="svc && !svc.hasDetails"
            >
              (target tahun {{ svc.year }} belum diupload)</template
            >.
          </div>
          <div v-else class="tgt-accs">
            <div v-for="a in pickedSvc.accounts" :key="a.code" class="tgt-acc">
              <div class="tgt-acc-head">
                <div class="tgt-acc-name" :title="`${a.code} ${a.name}`">
                  <span class="code">{{ a.code || "-" }}</span
                  >{{ a.name }}
                </div>
                <div class="tgt-acc-val">
                  <strong>{{ short(a.realization) }}</strong>
                  <small class="muted">/ {{ short(a.target) }}</small>
                  <span :class="'txt-' + pctTone(a.achievement)">{{
                    pctText(a.achievement)
                  }}</span>
                </div>
              </div>
              <div class="bar-track thick">
                <div
                  class="bar-fill"
                  :style="{
                    width: Math.min(100, a.achievement ?? 0) + '%',
                    background: TONE_COLOR[toneOf(a.achievement)],
                  }"
                ></div>
              </div>
              <ul class="tgt-svcs">
                <li v-for="s in a.services" :key="s.sku">
                  <span class="tgt-svc-name" :title="s.name"
                    ><span class="sku">{{ s.sku }}</span
                    >{{ s.name }}</span
                  >
                  <div class="bar-track">
                    <div
                      class="bar-fill"
                      :style="{
                        width: Math.min(100, s.achievement ?? 0) + '%',
                        background: TONE_COLOR[toneOf(s.achievement)],
                      }"
                    ></div>
                  </div>
                  <span class="tgt-svc-val"
                    >{{ short(s.realization) }}
                    <small class="muted">/ {{ short(s.target) }}</small
                    ><small v-if="s.count" class="muted">
                      · {{ s.count }} trx</small
                    ></span
                  >
                </li>
                <li
                  v-if="num(a.unmapped) > 0"
                  class="unmapped"
                  title="Rincian di Buku Harian tidak sama dengan nama atau kode layanan di master Tarif Layanan"
                >
                  <span class="tgt-svc-name"
                    >Belum terpetakan ke layanan ·
                    {{ a.unmappedCount }} trx</span
                  >
                  <span></span>
                  <span class="tgt-svc-val">{{ short(a.unmapped) }}</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>
      <!-- 3. Per unit / rincian + 4. komposisi + 5. piutang -->
      <section v-if="!isFinanceManager || unitScoped" class="row">
        <div v-if="unitScoped || unitId" class="card grow flush">
          <template v-if="unitScoped || unitId">
            <div class="card-head pad">
              <div>
                <h2>
                  Rincian Pendapatan {{ d.scope.unitCode ? $unit(d.scope.unitCode) : "" }} ·
                  {{ d.range.label }}
                </h2>
                <span>Per rincian layanan, hanya yang Final</span>
              </div>
            </div>
            <div class="tbl-wrap">
              <table class="t">
                <thead>
                  <tr>
                    <th>Rincian</th>
                    <th>Jenis</th>
                    <th class="r">Transaksi</th>
                    <th class="r">Realisasi</th>
                    <th style="width: 20%">Porsi</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!rincian.length">
                    <td colspan="5" class="empty">
                      Belum ada pendapatan Final di periode ini.
                    </td>
                  </tr>
                  <tr v-for="r in rincian" :key="r.label + r.revenueType">
                    <td>{{ r.label }}</td>
                    <td>
                      <span
                        class="tp"
                        :class="
                          r.revenueType === 'INTERNAL_UT' ? 'violet' : 'blue'
                        "
                        >{{
                          r.revenueType === "INTERNAL_UT"
                            ? "Internal UT"
                            : "Eksternal"
                        }}</span
                      >
                    </td>
                    <td class="r">{{ r.count }}</td>
                    <td class="r strong">{{ short(r.amount) }}</td>
                    <td>
                      <div class="bar-track">
                        <div
                          class="bar-fill"
                          :class="
                            r.revenueType === 'INTERNAL_UT' ? 'violet' : 'navy'
                          "
                          :style="{
                            width:
                              (rincianTotal
                                ? (num(r.amount) / rincianTotal) * 100
                                : 0) + '%',
                          }"
                        ></div>
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </div>

        <div class="side-col" :class="{ wide: !unitScoped && !unitId }">
          <div class="card side">
            <h2>Komposisi</h2>
            <template v-if="!unitScoped">
              <small class="muted">Per jenis</small>
              <div class="stack-bar">
                <span
                  :style="{
                    width: typeSplit.ekPct + '%',
                    background: '#034693',
                  }"
                ></span
                ><span
                  :style="{
                    width: typeSplit.iuPct + '%',
                    background: '#7c3aed',
                  }"
                ></span>
              </div>
              <div class="legend">
                <span
                  ><i style="background: #034693"></i>Eksternal
                  {{ Math.round(typeSplit.ekPct) }}%</span
                >
                <span
                  ><i style="background: #7c3aed"></i>Internal UT
                  {{ Math.round(typeSplit.iuPct) }}%</span
                >
              </div>
            </template>
            <small class="muted">Per sumber bayar</small>
            <div v-if="!sources.length" class="empty">Belum ada data.</div>
            <template v-else>
              <div class="stack-bar">
                <span
                  v-for="s in sources"
                  :key="s.code"
                  :style="{ width: s.pct + '%', background: s.color }"
                ></span>
              </div>
              <div class="legend">
                <span v-for="s in sources" :key="s.code"
                  ><i :style="{ background: s.color }"></i>{{ s.label }}
                  {{ Math.round(s.pct) }}%</span
                >
              </div>
            </template>
          </div>
          <div class="card side">
            <h2>Umur Piutang{{ unitScoped ? " Unit" : "" }}</h2>
            <div class="aging-grid">
              <div
                v-for="a in aging"
                :key="a.bucket"
                class="aging"
                :style="{ background: a.bg }"
              >
                <span :style="{ color: a.fg }">{{ a.label }}</span>
                <strong>{{ short(a.amount) }}</strong>
              </div>
            </div>
            <template v-if="!unitScoped && recv.topCustomers?.length">
              <small class="muted">Piutang terbesar</small>
              <div
                v-for="c in recv.topCustomers.slice(0, 3)"
                :key="c.name + c.unitCode"
                class="top-row"
              >
                <span
                  >{{ c.name }}
                  <small class="muted">{{ $unit(c.unitCode) }}</small></span
                >
                <strong>{{ short(c.amount) }}</strong>
              </div>
            </template>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.pd {
  /* Container query untuk menyejajarkan baris grafik dengan kartu KPI. */
  container: pd / inline-size;
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding-bottom: 32px;
  color: #111827;
}
.pd-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-end;
  gap: 16px;
}
.pd-title {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pd-crumb {
  font-size: 12.5px;
  color: #6b7280;
}
.pd-title h1 {
  margin: 0;
  font-size: 26px;
  font-weight: 700;
  color: #0b2144;
  letter-spacing: -0.02em;
}
.pd-title p {
  margin: 0;
  font-size: 13px;
  color: #6b7280;
}
.pd-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.seg {
  display: inline-flex;
  gap: 4px;
  padding: 4px;
  background: #eef1f6;
  border-radius: 10px;
}
.seg button {
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: #4b5563;
  font: 500 13px inherit;
  cursor: pointer;
}
.seg button.on {
  background: #034693;
  color: #fff;
}
.seg.small {
  background: #f3f4f6;
  border-radius: 9px;
}
.seg.small button {
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
}
.seg.small button.on {
  background: #fff;
  color: #0b2144;
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.pill {
  height: 40px;
  padding: 0 12px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  font-size: 13px;
  color: #374151;
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 16px;
}
.kpi {
  position: relative;
  overflow: hidden;
  border-radius: 12px;
  padding: 18px 20px;
  color: #fff;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  box-shadow: 0 4px 14px -4px rgba(17, 24, 39, 0.16);
}
.kpi:not(.plain)::before {
  content: "";
  position: absolute;
  width: 124px;
  height: 124px;
  right: -28px;
  top: -28px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.12);
  pointer-events: none;
}
.kpi > * {
  position: relative;
  z-index: 1;
}
.k-ico {
  position: absolute !important;
  top: 16px;
  right: 16px;
  width: 38px;
  height: 38px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.18);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.kpi.plain .k-ico {
  background: rgba(3, 70, 147, 0.1);
  color: #034693;
}
.kpi .k-lbl {
  padding-right: 46px;
}
.kpi strong {
  font-size: 24px;
  letter-spacing: -0.02em;
}
.k-lbl {
  font-size: 12.5px;
  opacity: 0.92;
}
.k-sub {
  font-size: 12px;
  opacity: 0.9;
}
.grad-navy {
  background: linear-gradient(135deg, #0b2144 0%, #034693 100%);
}
.grad-amber {
  background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
}
.grad-sky {
  background: linear-gradient(135deg, #38bdf8 0%, #0284c7 100%);
}
.grad-red {
  background: linear-gradient(135deg, #f87171 0%, #dc2626 100%);
}
.grad-green {
  background: linear-gradient(135deg, #34d399 0%, #059669 100%);
}
.kpi.plain {
  background: #fff;
  border: 1px solid #e5e7eb;
  color: #111827;
}
.muted {
  color: #6b7280;
  opacity: 1;
}
.pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tp {
  display: inline-flex;
  padding: 3px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.tp.green {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}
.tp.amber {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}
.tp.red {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}
.tp.blue {
  background: #eff6ff;
  color: #034693;
}
.tp.violet {
  background: #f5f3ff;
  color: #6d28d9;
}
.tp.gray {
  background: #f3f4f6;
  color: #4b5563;
}

.row {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: stretch;
}
.card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.card.flush {
  padding: 0;
  gap: 0;
  overflow: hidden;
}
.card h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #0b2144;
}
.grow {
  flex: 999 1 620px;
}
.side {
  flex: 1 1 320px;
}
/* Baris grafik + Perlu Tindakan mengikuti 4 kolom kartu KPI: grafik 3 kolom, Perlu Tindakan 1 kolom,
   supaya tepi kartu sejajar dengan kartu di atasnya. Lebar 4 kolom KPI = 4 x 230px + 3 x 16px. */
@container pd (min-width: 968px) {
  .row.kpi-aligned {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .row.kpi-aligned > .grow {
    grid-column: span 3;
  }
  .row.kpi-aligned > .grow:only-child {
    grid-column: 1 / -1;
  }
}
.side-col {
  flex: 1 1 320px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}
.side-col .card {
  flex: 0 0 auto;
}
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.card-head span {
  font-size: 12.5px;
  color: #6b7280;
}
.card-head.pad {
  padding: 16px 20px 12px;
}
.empty {
  font-size: 13px;
  color: #9ca3af;
  text-align: center;
  padding: 12px;
}

.chart {
  display: flex;
  gap: 10px;
  height: 200px;
  align-items: flex-end;
  padding: 8px 4px 0;
  border-bottom: 1px solid #e5e7eb;
}
.chart .col {
  flex: 1;
  height: 100%;
  position: relative;
  display: flex;
  justify-content: center;
  align-items: flex-end;
}
.chart .bar {
  width: 70%;
  min-height: 2px;
  border-radius: 6px 6px 0 0;
  background: #93c5fd;
  transition: height 0.3s;
}
.chart .bar.hit {
  background: #034693;
}
.chart .tline {
  position: absolute;
  left: 0;
  right: 0;
  height: 2px;
  background: #f59e0b;
}
.chart-lbl {
  display: flex;
  gap: 10px;
  padding: 0 4px;
}
.chart-lbl span {
  flex: 1;
  text-align: center;
  font-size: 11.5px;
  color: #6b7280;
}

.act {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px;
  border-radius: 10px;
  text-decoration: none;
  color: #111827;
}
.act-n {
  min-width: 36px;
  height: 36px;
  padding: 0 6px;
  border-radius: 9px;
  background: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
}
.act-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.act-txt strong {
  font-size: 13.5px;
  font-weight: 600;
}
.act-txt small {
  font-size: 12px;
  color: #6b7280;
}
.act.red {
  background: #fef2f2;
}
.act.red .act-n {
  color: #dc2626;
}
.act.amber {
  background: #fff7ed;
}
.act.amber .act-n {
  color: #d97706;
}
.act.blue {
  background: #eff6ff;
}
.act.blue .act-n {
  color: #034693;
}
.act.green {
  background: #ecfdf5;
}
.act.green .act-n {
  color: #047857;
}
a.act:hover {
  filter: brightness(0.97);
}

.tbl-wrap {
  overflow-x: auto;
}
.t {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 13.5px;
}
.t th {
  background: #fafafa;
  color: #6b7280;
  font-weight: 500;
  font-size: 12px;
  text-align: left;
  padding: 11px 14px;
  border-bottom: 1px solid #e5e7eb;
  white-space: nowrap;
}
.t td {
  padding: 12px 14px;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
}
.t tbody tr:last-child td {
  border-bottom: none;
}
.t tfoot td {
  background: #f8fafc;
  font-weight: 600;
  border-top: 1px solid #e5e7eb;
}
.t .r {
  text-align: right;
}
.t .strong {
  font-weight: 600;
}
.doc {
  font-weight: 600;
  color: #034693;
  margin-right: 6px;
}
.unit-tag {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 6px;
  background: #f3f4f6;
  color: #4b5563;
}
.txt-red,
.txt-bad {
  color: #dc2626;
}
.txt-amber,
.txt-warn {
  color: #b45309;
}
.txt-good {
  color: #047857;
}
.txt-muted {
  color: #9ca3af;
}

.bar-track {
  height: 8px;
  border-radius: 9999px;
  background: #f3f4f6;
  flex: 1;
  overflow: hidden;
}
.bar-track.light {
  height: 6px;
  background: rgba(255, 255, 255, 0.2);
  flex: none;
}
.bar-fill {
  height: 100%;
  border-radius: 9999px;
  background: #034693;
}
.bar-fill.sky {
  background: #7dd3fc;
}
.bar-fill.navy {
  background: #034693;
}
.bar-fill.violet {
  background: #7c3aed;
}
.bar-fill.good {
  background: #10b981;
}
.bar-fill.warn {
  background: #f59e0b;
}
.bar-fill.bad {
  background: #ef4444;
}
.bar-fill.muted {
  background: #d1d5db;
}
.ach {
  display: flex;
  align-items: center;
  gap: 8px;
}
.h-ico {
  display: flex;
  align-items: center;
  gap: 8px;
}
.h-ico svg {
  color: #034693;
}
.u-cell {
  display: flex;
  align-items: center;
  gap: 10px;
}
.u-ico {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.u-ico.big {
  width: 40px;
  height: 40px;
  border-radius: 10px;
}
.u-name {
  display: block;
  font-size: 11.5px;
}
.bar-track.thick {
  height: 10px;
}
.tgt-acc .bar-track,
.tgt-svcs .bar-track {
  flex: none;
}
.tgt-acc-head {
  flex: none;
}
.txt-navy {
  color: #034693;
}

.tgt {
  gap: 16px;
}
.tgt-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 11.5px;
  color: #6b7280;
}
.tgt-legend i {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 3px;
  margin-right: 5px;
}
.tgt-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 12px;
}
.tgt-card {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  background: #fff;
  text-align: left;
  font: inherit;
  color: inherit;
  cursor: pointer;
  transition:
    border-color 0.15s,
    box-shadow 0.15s,
    transform 0.15s;
}
.tgt-card:hover {
  border-color: #c7d7f5;
  transform: translateY(-1px);
}
.tgt-card.on {
  border-color: #034693;
  box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.1);
  background: #fbfcff;
}
.tgt-ring {
  position: relative;
  width: 68px;
  height: 68px;
  flex-shrink: 0;
}
.tgt-ring circle {
  transition: stroke-dasharray 0.6s ease-out;
}
.tgt-ring-ico {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.tgt-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}
.tgt-name {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}
.tgt-name strong {
  font-size: 13.5px;
}
.tgt-pct {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.02em;
}
.tgt-real {
  font-size: 15px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.tgt-real small {
  font-size: 12px;
  font-weight: 400;
  color: #6b7280;
}
.tgt-mix {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  font-size: 11.5px;
  color: #4b5563;
}
.tgt-mix i {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 2px;
  margin-right: 4px;
}
.tgt-mix i.ek {
  background: #034693;
}
.tgt-mix i.iu {
  background: #7c3aed;
}
.tgt-mix .recv {
  color: #b45309;
}
.tgt-card.static {
  cursor: default;
}
.tgt-card.static:hover {
  transform: none;
  border-color: #e5e7eb;
}
.side-col.wide {
  flex: 1 1 100%;
  flex-direction: row;
  flex-wrap: wrap;
}
.side-col.wide .card {
  flex: 1 1 360px;
}
.tgt-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tgt-foot small {
  font-size: 11.5px;
}
.tgt-chip {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.tgt-chip.ok {
  background: #ecfdf5;
  color: #047857;
}
.tgt-chip.info {
  background: #eff6ff;
  color: #034693;
}
.tgt-chip.warn {
  background: #fffbeb;
  color: #b45309;
}
.tgt-chip.bad {
  background: #fef2f2;
  color: #dc2626;
}
.tgt-chip.muted {
  background: #f3f4f6;
  color: #6b7280;
}
.tgt-detail {
  border-top: 1px solid #f3f4f6;
  padding-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tgt-detail-head {
  display: flex;
  align-items: center;
  gap: 12px;
}
.tgt-detail-head > div {
  display: flex;
  flex-direction: column;
}
.tgt-detail-head small {
  font-size: 12px;
}
.tgt-accs {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
  gap: 12px;
}
.tgt-acc {
  border: 1px solid #f0f2f5;
  border-radius: 12px;
  padding: 14px;
  background: #fcfcfd;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  gap: 8px;
  min-width: 0;
  align-self: start;
}
/* Baris 1: kode dan nama akun (satu baris, terpotong ...). Baris 2: realisasi / target dan persen. */
.tgt-acc-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.tgt-acc-name {
  font-size: 13px;
  font-weight: 600;
  color: #0b2144;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tgt-acc-name .code,
.tgt-svcs .sku {
  font-family: ui-monospace, monospace;
  font-size: 11px;
  color: #6b7280;
  margin-right: 6px;
  font-weight: 400;
}
.tgt-acc-val {
  font-size: 13px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.tgt-acc-val span {
  font-weight: 600;
  margin-left: 4px;
}
.tgt-svcs {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tgt-svcs li {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(60px, 1fr) auto;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
}
.tgt-svc-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #374151;
}
.tgt-svc-val {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.tgt-svcs li.unmapped {
  color: #9a6700;
  font-style: italic;
}
@media (max-width: 680px) {
  .tgt-accs {
    grid-template-columns: 1fr;
  }
  .tgt-svcs li {
    grid-template-columns: 1fr auto;
  }
  .tgt-svcs li .bar-track {
    grid-column: 1 / -1;
    grid-row: 2;
  }
}
.svc-t tbody tr {
  cursor: default;
}
.svc-unit {
  background: #f3f6fc;
  cursor: pointer !important;
}
.svc-acc {
  background: #fafbfe;
  cursor: pointer !important;
}
.svc-unit:hover,
.svc-acc:hover {
  background: #eaf0fb;
}
.svc-t .lv1 {
  padding-left: 34px;
  font-weight: 500;
}
.svc-t .lv2 {
  padding-left: 60px;
  color: #374151;
}
.svc-unmapped td {
  color: #9a6700;
  font-style: italic;
}
.svc-t .caret {
  display: inline-block;
  width: 16px;
  color: #6b7280;
}
.svc-t .code {
  font-family: ui-monospace, monospace;
  font-size: 11.5px;
  color: #1e3a8a;
  margin-right: 4px;
}
.pad-empty {
  padding: 0 20px 18px;
}
.ach span {
  font-size: 12.5px;
  font-weight: 600;
  min-width: 36px;
  text-align: right;
}

.stack-bar {
  display: flex;
  height: 12px;
  border-radius: 9999px;
  overflow: hidden;
  background: #f3f4f6;
}
.stack-bar.big {
  height: 18px;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 12.5px;
}
.legend i {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 3px;
  margin-right: 6px;
}
.aging-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.aging-grid.five {
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
}
.aging {
  padding: 10px 12px;
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.aging span {
  font-size: 11.5px;
}
.aging strong {
  font-size: 15px;
}
.aging small {
  font-size: 11.5px;
  color: #6b7280;
}
.hbar {
  display: flex;
  align-items: center;
  gap: 10px;
}
.hb-lbl {
  width: 56px;
  font-size: 13px;
  font-weight: 600;
}
.hb-val {
  min-width: 76px;
  text-align: right;
  font-size: 13px;
}
.top-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
}

.unit-tag.kind-int {
  background: #ede9fe;
  color: #6d28d9;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.chips button {
  height: 30px;
  padding: 0 12px;
  border-radius: 9999px;
  border: 1px solid #e5e7eb;
  background: #fff;
  font-size: 12.5px;
  color: #4b5563;
  cursor: pointer;
}
.chips button.on {
  background: #034693;
  border-color: #034693;
  color: #fff;
}
.mini-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: none;
  background: #034693;
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.mini-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.flash {
  margin: 0 20px 10px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 13px;
}
.flash.ok {
  background: #ecfdf5;
  color: #047857;
}
.flash.err {
  background: #fef2f2;
  color: #b91c1c;
}
.big-num {
  font-size: 22px;
  letter-spacing: -0.02em;
}
.link {
  font-size: 13px;
  font-weight: 600;
  color: #034693;
  text-decoration: none;
}
</style>
