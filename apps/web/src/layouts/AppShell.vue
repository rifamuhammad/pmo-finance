<script setup lang="ts">
import { ref, computed, watch, provide, onMounted, onUnmounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { apiFetch } from '../services/api';
import { formatDateTime } from '../utils/format';
import logoPmoEmblem from '../assets/logo-pmo-emblem.png';
import AppLauncherModal from '../components/AppLauncherModal.vue';
import OmnisearchModal from '../components/OmnisearchModal.vue';
import NavIcon from '../components/NavIcon.vue';

const auth = useAuthStore();
const router = useRouter();
const route = useRoute();


interface SidebarSubItem {
  id: string;
  label: string;
  to: string;
  icon?: string;
  /** Satu izin, atau daftar izin yang cukup salah satunya. */
  permission?: string | string[];
}

interface SidebarItem {
  id: string;
  label: string;
  to?: string;
  icon: string;
  permission?: string | string[];
  badge?: number;
  children?: SidebarSubItem[];
}

interface SidebarSection {
  id: string;
  title: string;
  items: SidebarItem[];
}

const sidebarCollapsed = ref(
  typeof window !== 'undefined' ? localStorage.getItem('pmo_sidebar_collapsed') === 'true' : false
);
const mobileSidebarOpen = ref(false);
const notifDrawerOpen = ref(false);
const profileMenuOpen = ref(false);
const appLauncherOpen = ref(false);
const cmdPaletteOpen = ref(false);

const notifications = ref<any[]>([]);
const notifLoading = ref(false);
const notifError = ref('');
const notifFilter = ref<'action' | 'history'>('action');
const notifWorkspaceFilter = ref<'ALL' | 'PENERIMAAN' | 'PENGELUARAN' | 'AKUNTANSI'>('ALL');
const hideReadHistory = ref(false);
const markingAllRead = ref(false);
const fiscalPeriods = ref<any[]>([]);

// Hanya satu grup sidebar yang terbuka. Membuka grup lain menutup yang sebelumnya,
// dan grup halaman aktif ikut dibuka supaya kelihatan sedang di menu mana.
const openGroups = ref<Record<string, boolean>>({});

const isGatewayScreen = computed(() => route.path === '/');

function setSingleOpenGroup(groupId: string | null) {
  openGroups.value = groupId ? { [groupId]: true } : {};
}

function getActiveGroupForPath(p: string): string | null {
  if (p.startsWith('/revenue')) return 'rev-transaksi';
  if (p === '/penerimaan/mutasi-bank' || p === '/penerimaan/verifikasi' || p === '/penerimaan/rekonsiliasi') return 'rev-rekonsiliasi';
  if (p.startsWith('/penerimaan/pembukuan')) return 'rev-pembukuan';
  if (p.startsWith('/penerimaan/laporan')) return 'rev-laporan';
  if (p.startsWith('/penerimaan/master')) return 'rev-master';
  if (p.startsWith('/pengeluaran/master')) return 'out-master';
  // Master Unit Bisnis dan Rekening Bank dipakai bersama, grupnya ikut workspace yang sedang dibuka.
  if (p.startsWith('/master/')) return auth.activeWorkspace === 'PENGELUARAN' ? 'out-master' : 'rev-master';
  // Aturan Hitung Honorarium ada di Master Pengeluaran.
  if (p.startsWith('/pengeluaran/pengaturan')) return 'out-master';
  if (p.startsWith('/budgets')) return 'budgets';
  if (/^\/pengeluaran\/(pengajuan|pengadaan|pencatatan|buku-pajak)/.test(p)) return 'out-belanja';
  if (p === '/pengeluaran/perjadin' || p.startsWith('/pengeluaran/perjadin/')) return 'out-perjadin';
  if (p.startsWith('/pengeluaran/block-grant')) return 'out-recon';
  if (p.startsWith('/reconciliation') && auth.activeWorkspace === 'PENGELUARAN') return 'out-recon';
  return null;
}

function toggleGroup(groupId: string) {
  if (sidebarCollapsed.value) {
    sidebarCollapsed.value = false;
    setSingleOpenGroup(groupId);
    return;
  }
  setSingleOpenGroup(openGroups.value[groupId] ? null : groupId);
}

function toggleDesktopSidebar() {
  sidebarCollapsed.value = !sidebarCollapsed.value;
}

watch(sidebarCollapsed, (val) => {
  if (typeof window !== 'undefined') {
    localStorage.setItem('pmo_sidebar_collapsed', String(val));
  }
});

const effectiveWorkspace = computed<'PENERIMAAN' | 'PENGELUARAN' | 'LAPORAN'>(() => {
  if (auth.activeWorkspace === 'LAPORAN' && auth.canAccessLaporan) return 'LAPORAN';
  if (auth.activeWorkspace === 'PENGELUARAN' && auth.canAccessPengeluaran) return 'PENGELUARAN';
  if (auth.activeWorkspace === 'PENERIMAAN' && auth.canAccessPenerimaan) return 'PENERIMAAN';
  if (auth.canAccessPenerimaan) return 'PENERIMAAN';
  return 'PENGELUARAN';
});

const workspaces = computed(() => [
  { code: 'PENERIMAAN', label: 'Penerimaan', home: '/dashboard', allowed: auth.canAccessPenerimaan },
  { code: 'PENGELUARAN', label: 'Pengeluaran', home: '/pengeluaran/ringkasan', allowed: auth.canAccessPengeluaran },
  { code: 'LAPORAN', label: 'Akuntansi', home: auth.accountingHome, allowed: auth.canAccessLaporan },
] as const);
const availableWorkspaces = computed(() => workspaces.value.filter(ws => ws.allowed));

function backToModulePicker() {
  mobileSidebarOpen.value = false;
  auth.resetWorkspace();
  router.push('/');
}

// DropX Admin Exact Sidebar Hierarchy (RBAC-filtered)
const sidebarSections = computed<SidebarSection[]>(() => {
  // FIN-48: modul Laporan Keuangan, hanya untuk melihat.
  if (effectiveWorkspace.value === 'LAPORAN') {
    return filterSectionsByPermission([
      ...(auth.canViewConsolidatedBooks
        ? [{ id: 'lap-home', title: 'RINGKASAN', items: [
            { id: 'lap-ringkasan', label: 'Ringkasan', to: '/laporan/ringkasan', icon: 'dashboard' },
          ] }]
        : []),
      // FIN-58: modul Akuntansi. Pembukuan mengikuti siklus bulanan: jurnal otomatis, cek buku besar, tutup buku.
      // Aset Tetap dan Penggajian dipindah ke Segera Hadir di halaman Pilih Modul.
      {
        id: 'lap-pembukuan',
        title: 'PEMBUKUAN',
        items: [
          { id: 'lap-jurnal', label: 'Daftar Jurnal', to: '/laporan/jurnal', icon: 'journal', permission: 'accounting:view' },
          { id: 'lap-buku-besar', label: 'Buku Besar', to: '/laporan/buku-besar', icon: 'book', permission: 'accounting:view' },
          { id: 'lap-siklus', label: 'Tutup Buku', to: '/laporan/siklus-akuntansi', icon: 'calendar-check', permission: 'accounting:view' },
        ],
      },
      {
        id: 'lap-kas-bank-pajak',
        title: 'KAS, BANK & PAJAK',
        items: [
          ...(auth.canViewConsolidatedBooks && ['accounting:view', 'accounting:bank:view'].some((p) => auth.hasPermission(p))
            ? [
                { id: 'lap-bku', label: 'Buku Kas Umum', to: '/laporan/bku', icon: 'wallet' },
                { id: 'lap-bank', label: 'Buku Bank', to: '/laporan/buku-bank', icon: 'building' },
              ]
            : []),
          // FIN-54
          ...(['report:view', 'accounting:view', 'procurement:finalize'].some((p) => auth.hasPermission(p))
            ? [{ id: 'lap-pajak', label: 'Buku Pajak', to: '/laporan/buku-pajak', icon: 'file-text' }]
            : []),
        ],
      },
      {
        id: 'lap-laporan',
        title: 'LAPORAN',
        items: [
          { id: 'lap-keuangan', label: 'Laporan Keuangan', to: '/laporan/keuangan', icon: 'bar-chart', permission: 'report:view' },
          ...(auth.canViewConsolidatedBooks
            ? [{ id: 'lap-lpj', label: 'Paket LPJ Bulanan', to: '/laporan/lpj', icon: 'layers' }]
            : []),
        ],
      },
    ]);
  }
  // Staf Unit: Ringkasan Pencatatan (FIN-73), menu Buku Harian, Invoice, Kuitansi, dan Master Pelanggan.
  if (effectiveWorkspace.value === 'PENERIMAAN' && auth.user?.roleCode === 'STAFF_UNIT') {
    return filterSectionsByPermission([
      {
        id: 'dashboard-sec',
        title: 'RINGKASAN',
        items: [{ id: 'dashboard', label: 'Ringkasan Pencatatan', to: '/dashboard', icon: 'dashboard' }],
      },
      {
        id: 'operasional',
        title: 'TRANSAKSI',
        items: [
          { id: 'rev-buku-harian', label: 'Buku Harian', to: '/revenue?tab=buku_harian', icon: 'journal', permission: 'revenue:view' },
          { id: 'rev-invoices', label: 'Invoice', to: '/revenue?tab=invoices', icon: 'file-text', permission: 'revenue:view' },
          { id: 'rev-kwitansi', label: 'Kuitansi', to: '/revenue?tab=kwitansi', icon: 'receipt-sub', permission: 'revenue:view' },
        ],
      },
      {
        id: 'master-penerimaan',
        title: 'MASTER DATA',
        items: [{ id: 'master-pelanggan', label: 'Pelanggan', to: '/penerimaan/master/pelanggan', icon: 'user-simple', permission: 'revenue:create' }],
      },
    ]);
  }
  if (effectiveWorkspace.value === 'PENERIMAAN') {
    const sections: SidebarSection[] = [
      {
        id: 'dashboard-sec',
        title: 'RINGKASAN',
        items: [
          {
            id: 'dashboard',
            label: 'Ringkasan Pendapatan',
            to: '/dashboard',
            icon: 'dashboard',
          },
        ],
      },
      {
        id: 'operasional',
        title: 'OPERASIONAL',
        items: [
          {
            id: 'rev-transaksi',
            label: 'Transaksi',
            icon: 'receipt',
            permission: 'revenue:view',
            children: [
              {
                id: 'rev-buku-harian',
                label: 'Buku Harian',
                to: '/revenue?tab=buku_harian',
                icon: 'journal',
                permission: 'revenue:view',
              },
              {
                id: 'rev-invoices',
                label: 'Invoice',
                to: '/revenue?tab=invoices',
                icon: 'file-text',
                permission: 'revenue:view',
              },
              {
                id: 'rev-kwitansi',
                label: 'Kuitansi',
                to: '/revenue?tab=kwitansi',
                icon: 'receipt-sub',
                permission: 'revenue:view',
              },
            ],
          },
          {
            id: 'rev-rekonsiliasi',
            label: 'Rekonsiliasi Bank',
            icon: 'bank',
            children: [
              {
                id: 'rev-mutasi-bank',
                label: 'Mutasi Bank',
                to: '/penerimaan/mutasi-bank',
                icon: 'transfer',
                permission: 'reconciliation:view',
              },
              {
                id: 'rev-verifikasi-pendapatan',
                label: 'Verifikasi Pendapatan',
                to: '/penerimaan/verifikasi',
                icon: 'check',
                permission: 'revenue:reconcile',
              },
              {
                id: 'rev-rekon-pendapatan',
                label: 'Rekonsiliasi Pendapatan',
                to: '/penerimaan/rekonsiliasi',
                icon: 'match',
                permission: 'reconciliation:view',
              },
            ],
          },
          {
            // FIN-33: Bendahara dan Manajer Unit
            id: 'rev-selisih',
            label: 'Selisih Rekonsiliasi',
            to: '/penerimaan/selisih',
            icon: 'check',
            permission: 'discrepancy:create',
          },
        ],
      },
      {
        id: 'pembukuan-laporan',
        title: 'AKUNTANSI',
        items: [
          {
            id: 'rev-pembukuan',
            label: 'Pembukuan',
            icon: 'book',
            permission: 'revenue:view',
            children: [
              {
                id: 'pembukuan-bku',
                label: 'Buku Kas Umum',
                to: '/penerimaan/pembukuan?section=bku',
                icon: 'wallet',
                permission: 'revenue:view',
              },
              {
                id: 'pembukuan-jurnal',
                label: 'Jurnal Umum',
                to: '/penerimaan/pembukuan?section=jurnal',
                icon: 'layers',
                permission: 'revenue:view',
              },
              {
                id: 'pembukuan-pajak',
                label: 'Perincian Pajak',
                to: '/penerimaan/pembukuan?section=perincian',
                icon: 'percent',
                permission: 'revenue:view',
              },
              {
                id: 'pembukuan-surat',
                label: 'Surat Penarikan Pajak',
                to: '/penerimaan/pembukuan?section=surat',
                icon: 'mail',
                permission: 'revenue:view',
              },
            ],
          },
          {
            id: 'rev-laporan',
            label: 'Laporan',
            icon: 'chart',
            permission: 'revenue:view',
            children: [
              {
                id: 'laporan-periodik',
                label: 'Laporan Periodik',
                to: '/penerimaan/laporan/periodik',
                icon: 'chart-bars',
                permission: 'revenuereport:view',
              },
              {
                id: 'laporan-realisasi',
                label: 'Realisasi RAB',
                to: '/penerimaan/laporan?section=realisasi',
                icon: 'target-arrow',
                permission: 'revenue:view',
              },
              {
                id: 'laporan-aging',
                label: 'Aging Piutang',
                to: '/penerimaan/laporan?section=aging',
                icon: 'clock',
                permission: 'receivable:view',
              },
              {
                id: 'laporan-rekap-sumber',
                label: 'Rekap Sumber Bayar',
                to: '/penerimaan/laporan/rekap-sumber',
                icon: 'money',
                permission: 'revenuerecap:view',
              },
            ],
          },
        ],
      },
      {
        id: 'master-penerimaan',
        title: 'MASTER DATA',
        items: [
          {
            id: 'rev-master',
            label: 'Master Pendapatan',
            icon: 'database',
            permission: 'revenue:view',
            children: [
              {
                id: 'master-layanan',
                label: 'Tarif Layanan',
                to: '/penerimaan/master/layanan',
                icon: 'tag',
                permission: 'revenue:view',
              },
              {
                id: 'master-pelanggan',
                label: 'Pelanggan',
                to: '/penerimaan/master/pelanggan',
                icon: 'users',
                permission: 'revenue:view',
              },
              {
                id: 'master-coa',
                label: 'Akun COA',
                to: '/penerimaan/master/coa',
                icon: 'list',
                permission: 'revenue:view',
              },
              {
                // FIN-38: satu master unit untuk Pendapatan dan Pengeluaran. Dikelola Super Admin.
                id: 'master-unit-bisnis',
                label: 'Unit Bisnis',
                to: '/master/unit-bisnis',
                icon: 'building',
                permission: 'admin:view',
              },
              {
                // FIN-39: satu master rekening untuk Pendapatan dan Pengeluaran. Dikelola Super Admin.
                id: 'master-rekening-bank',
                label: 'Rekening Bank',
                to: '/master/rekening-bank',
                icon: 'card',
                permission: ['admin:view', 'revenue:view'],
              },
              {
                id: 'master-bank',
                label: 'Rekening Setor Pajak',
                to: '/penerimaan/master/bank',
                icon: 'card',
                permission: 'revenue:view',
              },
              {
                id: 'master-penandatangan',
                label: 'Penandatangan',
                to: '/penerimaan/master/penandatangan',
                icon: 'pen',
                permission: 'revenue:view',
              },
              {
                id: 'target-pendapatan',
                label: 'Target Pendapatan',
                to: '/penerimaan/master/target',
                icon: 'target-arrow',
                permission: 'revenuetarget:view',
              },
            ],
          },
        ],
      },
    ];
    return filterSectionsByPermission(sections);
  }

  // PENGELUARAN workspace
  const outSections: SidebarSection[] = [
    {
      id: 'dashboard-sec',
      title: 'RINGKASAN',
      items: [
        // FIN-55: ringkasan dan antrean mengikuti alur Pengeluaran baru, bukan dashboard dan inbox approval versi lama.
        {
          id: 'dashboard',
          label: 'Ringkasan Pengeluaran',
          to: '/pengeluaran/ringkasan',
          icon: 'dashboard',
        },
        {
          id: 'approvals',
          label: 'Antrean Tugas',
          to: '/pengeluaran/antrean',
          icon: 'check',
          badge: auth.pengeluaranTaskCount > 0 ? auth.pengeluaranTaskCount : undefined,
        },
      ],
    },
    {
      id: 'operasional-out',
      title: 'OPERASIONAL',
      items: [
        {
          id: 'out-recon',
          label: 'Rekonsiliasi Bank',
          icon: 'bank',
          children: [
            { id: 'out-recon-bg', label: 'Dana Block Grant', to: '/pengeluaran/block-grant', icon: 'coins', permission: 'blockgrant:view' },
            { id: 'out-recon-bulanan', label: 'Rekonsiliasi Bulanan', to: '/reconciliation', icon: 'calendar-check', permission: 'reconciliation:view' },
          ],
        },
        {
          id: 'budgets',
          label: 'Anggaran',
          icon: 'pie',
          permission: 'budget:view',
          children: [
            { id: 'budgets-ringkasan', label: 'Ringkasan DRAUK', to: '/budgets', icon: 'layers', permission: 'budget:view' },
            { id: 'budgets-alokasi', label: 'Alokasi Dana', to: '/budgets/alokasi', icon: 'coins', permission: 'allocation:view' },
            { id: 'budgets-dokumen', label: 'Dokumen dan Revisi', to: '/budgets/dokumen', icon: 'file-text', permission: 'budget:view' },
          ],
        },
        {
          // Satu alur pengajuan biaya: diajukan unit, diproses Pengadaan, lalu dibayar Bendahara.
          id: 'out-belanja',
          label: 'Belanja',
          icon: 'bag',
          children: [
            { id: 'out-pengajuan', label: 'Pengajuan Biaya', to: '/pengeluaran/pengajuan', icon: 'file-plus', permission: 'costrequest:view' },
            { id: 'out-pengadaan', label: 'Pengadaan', to: '/pengeluaran/pengadaan', icon: 'cart', permission: 'procurement:view' },
            { id: 'out-pencatatan', label: 'Pembayaran', to: '/pengeluaran/pencatatan', icon: 'wallet', permission: 'procurement:finalize' },
            // FIN-54: Buku Pajak pindah ke Pengeluaran selama modul Akuntansi ditunda.
            ...(['report:view', 'accounting:view', 'procurement:finalize'].some((p) => auth.hasPermission(p))
              ? [{ id: 'out-pajak', label: 'Buku Pajak', to: '/pengeluaran/buku-pajak', icon: 'file-text' }]
              : []),
          ],
        },
        // Honorarium bulanan punya menu sendiri, terpisah dari Belanja (pengadaan ke vendor). Dipakai sekretariat KSU, Manajer Keuangan, GM, Bendahara, dan Pajak.
        ...(auth.honorariumAccess.view
          ? [{ id: 'out-honorarium', label: 'Honorarium KSU', to: '/pengeluaran/honorarium', icon: 'users' }]
          : []),
        // Perjalanan dinas: Staf Unit, Manajer Unit, Manajer Keuangan, GM PMO, dan Bendahara. Tarif dari SBM Peraturan Rektor UT 62/2026.
        // Pengajuan sampai dicairkan, lalu SPJ. Cek SPJ Bendahara ada di halaman detail SPJ, bukan menu sendiri.
        ...(['costrequest:view', 'procurement:view'].some((p) => auth.hasPermission(p))
          ? [
              {
                id: 'out-perjadin',
                label: 'Perjalanan Dinas',
                icon: 'plane',
                children: [
                  { id: 'out-perjadin-pengajuan', label: 'Pengajuan', to: '/pengeluaran/perjadin', icon: 'file-plus' },
                  { id: 'out-perjadin-spj', label: 'SPJ', to: '/pengeluaran/perjadin/spj', icon: 'file-text' },
                ],
              },
            ]
          : []),
        {
          id: 'out-laporan',
          label: 'Riwayat dan Laporan',
          to: '/pengeluaran/laporan',
          icon: 'history',
          permission: 'expense:view',
        },
        // Tagihan Langsung (alur PR/PO lama, di luar Iterasi 1) tidak tampil di sidebar. Halaman /procurement tetap ada.
      ],
    },
    {
      id: 'master-pengeluaran',
      title: 'MASTER DATA',
      items: [
        {
          id: 'out-master',
          label: 'Master Pengeluaran',
          icon: 'database',
          children: [
            { id: 'out-master-unit', label: 'Unit Bisnis', to: '/master/unit-bisnis', icon: 'building', permission: ['admin:view', 'allocation:view'] },
            { id: 'out-master-vendor', label: 'Vendor', to: '/pengeluaran/master/vendor', icon: 'tag', permission: 'procurement:view' },
            { id: 'out-master-coa', label: 'Akun Beban', to: '/pengeluaran/master/coa', icon: 'list', permission: 'accounting:view' },
            { id: 'out-master-bank', label: 'Rekening Bank', to: '/master/rekening-bank', icon: 'card', permission: ['admin:view', 'reconciliation:view'] },
            ...(auth.honorariumAccess.employees
              ? [
                  { id: 'out-master-karyawan', label: 'Karyawan PMO', to: '/pengeluaran/master/karyawan', icon: 'users' },
                ]
              : []),
            ...(auth.honorariumAccess.manage
              ? [{ id: 'out-master-honorarium', label: 'Aturan Hitung Honorarium', to: '/pengeluaran/pengaturan/honorarium', icon: 'users' }]
              : []),
            ...(auth.hasPermission('procurement:approve') && auth.hasAnyRole('FINANCE_MANAGER', 'SUPER_ADMIN')
              ? [
                  { id: 'out-master-perjadin', label: 'Tarif Perjalanan Dinas', to: '/pengeluaran/pengaturan/perjadin', icon: 'plane' },
                ]
              : []),
          ],
        },
      ],
    },
  ];
  return filterSectionsByPermission(outSections);
});

function allowed(p?: string | string[]): boolean {
  if (!p) return true;
  return Array.isArray(p) ? p.some((x) => auth.hasPermission(x)) : auth.hasPermission(p);
}

function filterSectionsByPermission(sections: SidebarSection[]): SidebarSection[] {
  return sections
    .map((sec) => {
      const visibleItems = sec.items
        .map((item) => {
          if (item.children) {
            const visibleChildren = item.children.filter((c) => allowed(c.permission));
            if (visibleChildren.length === 0) return null;
            return { ...item, children: visibleChildren };
          }
          if (!allowed(item.permission)) return null;
          return item;
        })
        .filter(Boolean) as SidebarItem[];
      return { ...sec, items: visibleItems };
    })
    .filter((sec) => sec.items.length > 0);
}

function isLinkActive(to: string): boolean {
  const [targetPath, queryStr] = to.split('?');
  // Perjalanan dinas: halaman /spj dan detail SPJ menyalakan menu SPJ; pengajuan baru, detail, dan ubah menyalakan Pengajuan.
  if (targetPath === '/pengeluaran/perjadin/spj') return route.path === targetPath || route.path.startsWith('/pengeluaran/perjadin/spj/');
  if (targetPath === '/pengeluaran/perjadin') {
    return route.path === targetPath || (route.path.startsWith('/pengeluaran/perjadin/') && !isLinkActive('/pengeluaran/perjadin/spj'));
  }
  if (route.path !== targetPath) return false;
  if (!queryStr) return true;
  const params = new URLSearchParams(queryStr);
  for (const [k, v] of params.entries()) {
    const curVal = typeof route.query[k] === 'string' ? route.query[k] : '';
    if (!curVal) {
      if (targetPath === '/revenue' && k === 'tab' && v === 'buku_harian') return true;
      if (targetPath === '/penerimaan/pembukuan' && k === 'section' && v === 'bku') return true;
      if (targetPath === '/penerimaan/laporan' && k === 'section' && v === 'realisasi') return true;
      return false;
    }
    if (curVal !== v) return false;
  }
  return true;
}

function isGroupActive(item: SidebarItem): boolean {
  if (!item.children) return Boolean(item.to && isLinkActive(item.to));
  return item.children.some((c) => isLinkActive(c.to));
}

function navigateTo(to: string) {
  mobileSidebarOpen.value = false;
  router.push(to);
}

// Dynamic Breadcrumb rendered inside <main> above H1 (DropX 1:1 pattern!)
const breadcrumbItems = computed<Array<{ label: string; to?: string }>>(() => {
  const domainLabel = { PENERIMAAN: 'Penerimaan', PENGELUARAN: 'Pengeluaran', LAPORAN: 'Akuntansi' }[effectiveWorkspace.value];
  const base: Array<{ label: string; to?: string }> = [{ label: domainLabel, to: effectiveWorkspace.value === 'LAPORAN' ? auth.accountingHome : effectiveWorkspace.value === 'PENGELUARAN' ? '/pengeluaran/ringkasan' : '/dashboard' }];
  // FIN-48
  const laporan: Record<string, [string, string]> = {
    '/laporan/jurnal': ['Pembukuan', 'Daftar Jurnal'],
    '/laporan/buku-besar': ['Pembukuan', 'Buku Besar'],
    '/laporan/bku': ['Kas, Bank & Pajak', 'Buku Kas Umum'],
    '/laporan/buku-bank': ['Kas, Bank & Pajak', 'Buku Bank'],
    '/laporan/buku-pajak': ['Kas, Bank & Pajak', 'Buku Pajak'],
    '/laporan/siklus-akuntansi': ['Pembukuan', 'Tutup Buku'],
    '/laporan/keuangan': ['Laporan', 'Laporan Keuangan'],
    '/laporan/lpj': ['Laporan', 'Paket LPJ Bulanan'],
    '/laporan/realisasi': ['Laporan', 'Realisasi Anggaran'],
  };
  if (laporan[route.path]) {
    base.push({ label: laporan[route.path][0] }, { label: laporan[route.path][1] });
    return base;
  }

  if (route.path === '/dashboard') {
    return [{ label: 'Dashboard' }];
  }
  // FIN-55
  if (route.path === '/pengeluaran/ringkasan') return [{ label: domainLabel }, { label: 'Ringkasan' }];
  if (route.path === '/pengeluaran/antrean') return [{ label: domainLabel, to: '/pengeluaran/ringkasan' }, { label: 'Antrean Tugas' }];
  if (route.path === '/revenue') {
    const tab = String(route.query.tab || 'buku_harian');
    base.push({ label: 'Transaksi' });
    if (tab === 'invoices') base.push({ label: 'Invoice' });
    else if (tab === 'kwitansi') base.push({ label: 'Kuitansi' });
    else base.push({ label: 'Buku Harian' });
    return base;
  }
  if (route.path === '/reconciliation') {
    base.push({ label: 'Rekonsiliasi Bank' });
    if (effectiveWorkspace.value !== 'PENERIMAAN') base.push({ label: 'Rekonsiliasi Bulanan' });
    return base;
  }
  const belanja: Record<string, string> = { '/pengeluaran/pengajuan': 'Pengajuan Biaya', '/pengeluaran/pengadaan': 'Pengadaan', '/pengeluaran/pencatatan': 'Pembayaran', '/pengeluaran/buku-pajak': 'Buku Pajak' };
  if (route.path === '/pengeluaran/honorarium') {
    base.push({ label: 'Honorarium KSU' });
    return base;
  }
  if (route.path === '/pengeluaran/perjadin' || route.path.startsWith('/pengeluaran/perjadin/')) {
    // Pengeluaran > Perjalanan Dinas > Pengajuan atau SPJ > halaman di bawahnya.
    const spj = isLinkActive('/pengeluaran/perjadin/spj');
    const daftar = spj ? '/pengeluaran/perjadin/spj' : '/pengeluaran/perjadin';
    base.push({ label: 'Perjalanan Dinas' });
    const sub = route.name === 'pengeluaran-perjadin-baru' ? 'Pengajuan Baru' : route.name === 'pengeluaran-perjadin-ubah' ? 'Ubah Pengajuan' : route.path === daftar ? '' : 'Detail';
    base.push(sub ? { label: spj ? 'SPJ' : 'Pengajuan', to: daftar } : { label: spj ? 'SPJ' : 'Pengajuan' });
    if (sub) base.push({ label: sub });
    return base;
  }
  if (belanja[route.path]) {
    base.push({ label: 'Belanja' });
    base.push({ label: belanja[route.path] });
    return base;
  }
  if (route.path === '/budgets' || route.path === '/budgets/alokasi' || route.path === '/budgets/dokumen') {
    base.push({ label: 'Anggaran' });
    base.push({ label: route.path === '/budgets/alokasi' ? 'Alokasi Dana' : route.path === '/budgets/dokumen' ? 'Dokumen dan Revisi' : 'Ringkasan DRAUK' });
    return base;
  }
  if (route.path === '/pengeluaran/block-grant') {
    base.push({ label: 'Rekonsiliasi Bank' });
    base.push({ label: 'Dana Block Grant' });
    return base;
  }
  if (route.path === '/penerimaan/mutasi-bank') {
    base.push({ label: 'Rekonsiliasi Bank' }, { label: 'Mutasi Bank' });
    return base;
  }
  if (route.path === '/penerimaan/verifikasi') {
    base.push({ label: 'Rekonsiliasi Bank' }, { label: 'Verifikasi Pendapatan' });
    return base;
  }
  if (route.path === '/penerimaan/rekonsiliasi') {
    base.push({ label: 'Rekonsiliasi Bank' }, { label: 'Rekonsiliasi Pendapatan' });
    return base;
  }
  if (route.path === '/penerimaan/pembukuan') {
    const sec = String(route.query.section || 'bku');
    base.push({ label: 'Pembukuan' });
    if (sec === 'jurnal') base.push({ label: 'Jurnal Umum' });
    else if (sec === 'perincian') base.push({ label: 'Perincian Pajak' });
    else if (sec === 'surat') base.push({ label: 'Surat Penarikan Pajak' });
    else base.push({ label: 'Buku Kas Umum' });
    return base;
  }
  if (route.path === '/penerimaan/selisih') {
    base.push({ label: 'Selisih Rekonsiliasi' });
    return base;
  }
  if (route.path === '/penerimaan/laporan/periodik') {
    base.push({ label: 'Laporan' });
    base.push({ label: 'Laporan Periodik' });
    return base;
  }
  if (route.path === '/penerimaan/laporan/rekap-sumber') {
    base.push({ label: 'Laporan' });
    base.push({ label: 'Rekap Sumber Bayar' });
    return base;
  }
  if (route.path === '/penerimaan/laporan') {
    const sec = String(route.query.section || 'realisasi');
    base.push({ label: 'Laporan' });
    base.push({ label: sec === 'aging' ? 'Aging Piutang' : 'Realisasi RAB' });
    return base;
  }
  if (route.path.startsWith('/pengeluaran/pengaturan')) {
    base.push({ label: 'Master Pengeluaran' });
    base.push({ label: route.path.endsWith('/perjadin') ? 'Tarif Perjalanan Dinas' : 'Aturan Hitung Honorarium' });
    return base;
  }
  if (route.path.startsWith('/pengeluaran/master')) {
    const sec = String(route.params.section || route.path.split('/').pop() || 'unit');
    const labels: Record<string, string> = { unit: 'Unit Bisnis', vendor: 'Vendor', coa: 'Akun Beban', bank: 'Rekening Bank', karyawan: 'Karyawan PMO' };
    base.push({ label: 'Master Pengeluaran' });
    base.push({ label: labels[sec] ?? 'Unit Bisnis' });
    return base;
  }
  if (route.path.startsWith('/penerimaan/master')) {
    const sec = route.path === '/penerimaan/master/target' ? 'target' : String(route.params.section || route.query.section || 'layanan');
    base.push({ label: 'Master Pendapatan' });
    if (sec === 'target') base.push({ label: 'Target Pendapatan' });
    else if (sec === 'pelanggan') base.push({ label: 'Pelanggan' });
    else if (sec === 'coa' || sec === 'coa-pajak') base.push({ label: 'Akun COA' });
    else if (sec === 'bank' || sec === 'bank-pejabat') base.push({ label: 'Rekening Bank' });
    else if (sec === 'penandatangan') base.push({ label: 'Penandatangan' });
    else base.push({ label: 'Tarif Layanan' });
    return base;
  }
  base.push({ label: String(route.meta.title || 'Modul') });
  return base;
});

const activePeriodLabel = computed(() => {
  const code = auth.activePeriod?.code || fiscalPeriods.value[0]?.code || '';
  const month = /^FP-(\d{4})-(0[1-9]|1[0-2])$/.exec(code);
  if (!month) return code;
  return new Date(Number(month[1]), Number(month[2]) - 1, 1)
    .toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
});

const todayCalendar = computed(() => {
  const now = new Date();
  const day = new Intl.DateTimeFormat('id-ID', { day: 'numeric', timeZone: 'Asia/Jakarta' }).format(now);
  const month = new Intl.DateTimeFormat('id-ID', { month: 'short', timeZone: 'Asia/Jakarta' }).format(now).replace('.', '');
  const full = new Intl.DateTimeFormat('id-ID', { dateStyle: 'full', timeZone: 'Asia/Jakarta' }).format(now);
  return { day, month, full };
});

const userInitials = computed(() => {
  const name = auth.user?.fullName || 'PM';
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] || '')
    .join('')
    .toUpperCase();
});

const shortDisplayName = computed(() => {
  const full = auth.user?.fullName || 'Pengguna';
  return full.replace(/\s*\([^)]*\)\s*/g, ' ').split(',')[0].trim();
});

const shortRoleName = computed(() => {
  const r = auth.effectiveRoleName || 'User';
  return r.replace(/\s*\([^)]*\)\s*/g, ' ').split('/')[0].trim();
});

const searchPlaceholder = computed(() =>
  effectiveWorkspace.value === 'PENERIMAAN'
    ? 'Cari kuitansi, invoice, akun, pelanggan...'
    : 'Cari modul, dokumen, transaksi...'
);

const unreadCount = computed(() => {
  return Math.max(0, Number(auth.unreadNotifications || 0));
});

const actionNotifications = computed(() =>
  notifications.value.filter((n) => Boolean(n.needsAction))
);

const historyNotifications = computed(() =>
  notifications.value.filter((n) => !n.needsAction)
);

const actionUnreadCount = computed(() => actionNotifications.value.length);

const historyUnreadCount = computed(() =>
  historyNotifications.value.filter((n) => !n.isRead).length
);

const historyHasReadItems = computed(() =>
  historyNotifications.value.some((n) => Boolean(n.isRead))
);

const tabBaseNotifications = computed(() =>
  notifFilter.value === 'action' ? actionNotifications.value : historyNotifications.value
);

const notifWorkspaceOptions = computed(() => {
  const present = new Set(
    tabBaseNotifications.value
      .map((n) => String(n.workspace || ''))
      .filter((ws) => ws === 'PENERIMAAN' || ws === 'PENGELUARAN' || ws === 'AKUNTANSI')
  );
  if (present.size < 2) return [];
  const labels: Record<string, string> = {
    PENERIMAAN: 'Penerimaan',
    PENGELUARAN: 'Pengeluaran',
    AKUNTANSI: 'Akuntansi',
  };
  return [
    { key: 'ALL' as const, label: 'Semua' },
    ...(['PENERIMAAN', 'PENGELUARAN', 'AKUNTANSI'] as const)
      .filter((k) => present.has(k))
      .map((k) => ({ key: k, label: labels[k] })),
  ];
});

const filteredNotifications = computed(() => {
  let list = tabBaseNotifications.value;
  if (notifWorkspaceFilter.value !== 'ALL') {
    list = list.filter((n) => n.workspace === notifWorkspaceFilter.value);
  }
  if (notifFilter.value === 'history' && hideReadHistory.value) {
    list = list.filter((n) => !n.isRead);
  }
  return list.slice(0, 25);
});

const pengeluaranActionCount = computed(() =>
  actionNotifications.value.filter((n) => n.workspace === 'PENGELUARAN').length
);

function timeBucketOf(iso?: string | null): 'Hari ini' | 'Kemarin' | 'Lebih lama' {
  if (!iso) return 'Lebih lama';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Lebih lama';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const ts = d.getTime();
  if (ts >= startOfToday) return 'Hari ini';
  if (ts >= startOfYesterday) return 'Kemarin';
  return 'Lebih lama';
}

const groupedNotifications = computed(() => {
  const order: Array<'Hari ini' | 'Kemarin' | 'Lebih lama'> = ['Hari ini', 'Kemarin', 'Lebih lama'];
  const map = new Map<string, any[]>();
  for (const n of filteredNotifications.value) {
    const bucket = timeBucketOf(n.createdAt);
    const list = map.get(bucket) ?? [];
    list.push(n);
    map.set(bucket, list);
  }
  return order.filter((k) => map.has(k)).map((label) => ({ label, items: map.get(label)! }));
});

function workspaceTagLabel(ws?: string | null): string {
  if (!ws || ws === 'SISTEM') return '';
  if (ws === 'PENERIMAAN') return effectiveWorkspace.value === 'PENERIMAAN' ? '' : 'Penerimaan';
  if (ws === 'PENGELUARAN') return effectiveWorkspace.value === 'PENGELUARAN' ? '' : 'Pengeluaran';
  if (ws === 'AKUNTANSI') return effectiveWorkspace.value === 'LAPORAN' ? '' : 'Akuntansi';
  return '';
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Baru saja';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} mnt`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} jam`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay} hr`;
  const d = new Date(ts);
  const nowYear = new Date().getFullYear();
  return d.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'short',
    ...(d.getFullYear() !== nowYear ? { year: 'numeric' } : {}),
  });
}

async function loadNotifications(showSpinner = false, autoSelectTab = false) {
  if (!auth.token) return;
  if (showSpinner) notifLoading.value = true;
  notifError.value = '';
  try {
    const res = await apiFetch<any[]>('/reports/notifications');
    const items = Array.isArray(res.data) ? res.data : [];
    notifications.value = items;
    const serverUnread = typeof res.meta?.unreadCount === 'number'
      ? res.meta.unreadCount
      : items.filter((n) => !n.isRead).length;
    auth.unreadNotifications = serverUnread;
    if (autoSelectTab) {
      notifFilter.value = items.some((n) => n.needsAction) ? 'action' : 'history';
      notifWorkspaceFilter.value = 'ALL';
    }
  } catch (err: any) {
    if (showSpinner) {
      notifError.value = err?.message || 'Gagal memuat notifikasi.';
    }
  } finally {
    notifLoading.value = false;
  }
}

async function loadMasterContext() {
  await loadNotifications(false, true);
}

async function openNotificationDrawer() {
  profileMenuOpen.value = false;
  notifDrawerOpen.value = !notifDrawerOpen.value;
  if (notifDrawerOpen.value && auth.token) {
    await loadNotifications(notifications.value.length === 0, true);
  }
}

function selectNotifTab(tab: 'action' | 'history') {
  notifFilter.value = tab;
  notifWorkspaceFilter.value = 'ALL';
}

function openPengeluaranQueueFromNotif() {
  notifDrawerOpen.value = false;
  if (auth.canAccessPengeluaran) auth.setWorkspace('PENGELUARAN');
  router.push('/pengeluaran/antrean');
}

async function markAllNotificationsRead() {
  if (markingAllRead.value || unreadCount.value === 0) return;
  markingAllRead.value = true;
  try {
    await apiFetch('/reports/notifications/read-all', { method: 'PATCH' });
    notifications.value = notifications.value.map((n) => ({ ...n, isRead: true }));
    auth.unreadNotifications = 0;
  } catch {
    notifError.value = 'Gagal menandai notifikasi sebagai dibaca.';
  } finally {
    markingAllRead.value = false;
  }
}

async function handleNotificationClick(n: any) {
  if (!n.isRead) {
    n.isRead = true;
    auth.unreadNotifications = Math.max(0, unreadCount.value - 1);
    apiFetch(`/reports/notifications/${n.id}/read`, { method: 'PATCH' })
      .then(() => auth.refreshCounters())
      .catch(() => {});
  }
  notifDrawerOpen.value = false;
  const dest = String(n.targetUrl || n.link || '').trim();
  if (dest) {
    if ((dest.startsWith('/revenue') || dest.startsWith('/penerimaan')) && auth.canAccessPenerimaan) {
      auth.setWorkspace('PENERIMAAN');
    } else if (dest.startsWith('/laporan') && auth.canAccessLaporan) {
      auth.setWorkspace('LAPORAN');
    } else if (
      ['/pengeluaran', '/budgets', '/procurement', '/approvals', '/accounting', '/assets', '/hris', '/reports'].some((p) =>
        dest.startsWith(p)
      ) &&
      auth.canAccessPengeluaran
    ) {
      auth.setWorkspace('PENGELUARAN');
    }
    router.push(dest);
  }
}

watch(
  () => auth.user?.id,
  (newId, oldId) => {
    if (newId && newId !== oldId) {
      notifications.value = [];
      notifFilter.value = 'action';
      notifWorkspaceFilter.value = 'ALL';
      hideReadHistory.value = false;
      loadNotifications(false, true);
    }
  }
);

watch(
  () => auth.unreadNotifications,
  () => {
    if (notifDrawerOpen.value && auth.token) {
      loadNotifications(false);
    }
  }
);

async function handleLogout() {
  profileMenuOpen.value = false;
  try {
    await auth.logout();
  } finally {
    router.replace('/login');
  }
}

function handleGlobalKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    cmdPaletteOpen.value = !cmdPaletteOpen.value;
  }
  if (e.key === 'Escape') {
    notifDrawerOpen.value = false;
    profileMenuOpen.value = false;
    mobileSidebarOpen.value = false;
  }
}

function handleOutsideClick(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (!target.closest('.topbar-user-wrap')) {
    profileMenuOpen.value = false;
  }
  if (!target.closest('.topbar-notif-wrap')) {
    notifDrawerOpen.value = false;
  }
}

provide('openOmnisearch', () => {
  cmdPaletteOpen.value = true;
});

// Ensure active workspace is valid whenever user visits a direct inner page
watch(
  () => route.path,
  (p) => {
    mobileSidebarOpen.value = false;
    if (p !== '/' && auth.activeWorkspace === 'GATEWAY') {
      auth.ensureValidWorkspace();
    }
    if (p === '/dashboard' || p === '/revenue' || p.startsWith('/penerimaan')) {
      if (auth.canAccessPenerimaan) auth.setWorkspace('PENERIMAAN');
    }
    if (p.startsWith('/laporan') && auth.canAccessLaporan) auth.setWorkspace('LAPORAN');
    // Halaman Pengeluaran dibuka dari tautan (Antrean Tugas, notifikasi): sidebar ikut pindah ke Pengeluaran.
    if ((p.startsWith('/pengeluaran') || p.startsWith('/budgets')) && auth.activeWorkspace !== 'PENGELUARAN' && auth.canAccessPengeluaran) {
      auth.setWorkspace('PENGELUARAN');
    }
    setSingleOpenGroup(getActiveGroupForPath(p));
  },
  { immediate: true }
);

onMounted(() => {
  // Profil, penghitung, dan flag dev disegarkan tiap aplikasi dibuka, bukan hanya saat login.
  if (auth.token) auth.fetchMe();
  loadMasterContext();
  window.addEventListener('keydown', handleGlobalKeydown);
  document.addEventListener('click', handleOutsideClick);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleGlobalKeydown);
  document.removeEventListener('click', handleOutsideClick);
});
</script>

<template>
  <div
    class="dropx-shell"
    :class="{
      'is-collapsed': sidebarCollapsed,
      'is-gateway': isGatewayScreen,
    }"
  >
    <a href="#main-content" class="skip-link">Lewati ke konten utama</a>

    <!-- Mobile Backdrop -->
    <div
      v-if="!isGatewayScreen && mobileSidebarOpen"
      class="sb-mobile-backdrop"
      @click="mobileSidebarOpen = false"
    ></div>

    <!-- ==================== LEFT VERTICAL SIDEBAR (DROPX 252px / 60px PURE WHITE) ==================== -->
    <aside
      v-if="!isGatewayScreen"
      class="dropx-sidebar"
      :class="{ 'is-mobile-open': mobileSidebarOpen }"
      aria-label="Navigasi Utama Modul"
    >
      <!-- Flush 69px Pure White Brand Header (aligns seamlessly with 69px Topbar) -->
      <div class="sb-brand">
        <button
          type="button"
          class="sb-brand-btn"
          title="Kembali ke Pilih Modul Utama"
          @click="backToModulePicker"
        >
          <img :src="logoPmoEmblem" alt="Logo PMO UTama" class="sb-logo-img" />
          <div v-if="!sidebarCollapsed" class="sb-brand-text">
            <strong>PMO UTama</strong>
            <span>FINANCE ERP</span>
          </div>
        </button>

        <button
          type="button"
          class="sb-mobile-close"
          aria-label="Tutup menu navigasi"
          @click="mobileSidebarOpen = false"
        >
          &times;
        </button>
      </div>

      <!-- Scrollable Navigation Menu -->
      <nav class="sb-nav" aria-label="Menu Modul">
        <div
          v-for="(sec, sIdx) in sidebarSections"
          :key="sec.id"
          class="sb-section"
          :class="{ 'is-first': sIdx === 0 }"
        >
          <p v-if="!sidebarCollapsed" class="sb-section-title">{{ sec.title }}</p>

          <ul class="sb-list">
            <li v-for="item in sec.items" :key="item.id" class="sb-li">
              <!-- Parent Accordion Group -->
              <template v-if="item.children">
                <button
                  type="button"
                  class="sb-item"
                  :class="{ active: isGroupActive(item) }"
                  :title="sidebarCollapsed ? item.label : ''"
                  :aria-expanded="Boolean(openGroups[item.id])"
                  @click="toggleGroup(item.id)"
                >
                  <span class="sb-ico" aria-hidden="true">
                    <NavIcon :name="item.icon" :size="17" :stroke-width="1.75" />
                  </span>
                  <span v-if="!sidebarCollapsed" class="sb-label">{{ item.label }}</span>
                  <svg
                    v-if="!sidebarCollapsed"
                    class="sb-chevron"
                    :class="{ rotated: openGroups[item.id] }"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>

                <!-- Subtle Tree Submenu with Crisp 13.5px Micro-Icons & Soft Active Pill -->
                <ul v-if="!sidebarCollapsed && openGroups[item.id]" class="sb-sublist">
                  <li v-for="child in item.children" :key="child.id">
                    <button
                      type="button"
                      class="sb-subitem"
                      :class="{ active: isLinkActive(child.to) }"
                      @click="navigateTo(child.to)"
                    >
                      <span class="sb-subico" aria-hidden="true">
                        <NavIcon :name="child.icon" :size="13.5" :stroke-width="1.8" />
                      </span>
                      <span class="sb-sublabel">{{ child.label }}</span>
                    </button>
                  </li>
                </ul>
              </template>

              <!-- Direct Link -->
              <template v-else>
                <button
                  type="button"
                  class="sb-item"
                  :class="{ active: item.to ? isLinkActive(item.to) : false }"
                  :title="sidebarCollapsed ? item.label : ''"
                  @click="item.to && navigateTo(item.to)"
                >
                  <span class="sb-ico" aria-hidden="true">
                    <NavIcon :name="item.icon" :size="17" :stroke-width="1.75" />
                  </span>
                  <span v-if="!sidebarCollapsed" class="sb-label">{{ item.label }}</span>
                  <span v-if="!sidebarCollapsed && item.badge" class="sb-badge">{{ item.badge }}</span>
                </button>
              </template>
            </li>
          </ul>
        </div>
      </nav>
    </aside>

    <!-- ==================== RIGHT COLUMN: FROSTED 69px TOPBAR + MAIN ==================== -->
    <div class="dropx-main-col">
      <header class="dropx-topbar">
        <div class="topbar-left">
          <!-- Gateway Mode Brand OR Sidebar Collapse Trigger -->
          <template v-if="isGatewayScreen">
            <div class="gw-brand">
              <img :src="logoPmoEmblem" alt="Logo PMO UTama" class="sb-logo-img" />
              <div class="sb-brand-text">
                <strong>PMO UTama</strong>
                <span>FINANCE ERP</span>
              </div>
            </div>
          </template>
          <template v-else>
            <button
              type="button"
              class="tb-icon-btn desktop-only"
              :title="sidebarCollapsed ? 'Perluas Sidebar' : 'Ciutkan Sidebar'"
              aria-label="Ubah ukuran sidebar"
              @click="toggleDesktopSidebar"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <line x1="9" y1="3" x2="9" y2="21" />
                <path v-if="!sidebarCollapsed" d="m15 15-3-3 3-3" />
                <path v-else d="m13 9 3 3-3 3" />
              </svg>
            </button>

            <button
              type="button"
              class="tb-menu-btn mobile-only"
              aria-label="Buka menu navigasi"
              @click="mobileSidebarOpen = true"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <line x1="3" y1="6" x2="21" y2="6" />
                <line x1="3" y1="12" x2="21" y2="12" />
                <line x1="3" y1="18" x2="21" y2="18" />
              </svg>
              <span>Menu</span>
            </button>

            <!-- Wide DropX Search Bar (h-10 rounded-xl) -->
            <button
              type="button"
              class="tb-search-bar"
              aria-label="Cari di ruang kerja"
              @click="cmdPaletteOpen = true"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.35-4.35" />
              </svg>
              <span class="tb-search-text">{{ searchPlaceholder }}</span>
              <kbd class="tb-kbd">Ctrl K</kbd>
            </button>
          </template>
        </div>

        <div class="topbar-right">
          <!-- Compact Calendar Date Tile -->
          <div
            class="tb-date-tile"
            role="img"
            :aria-label="`Hari ini, ${todayCalendar.full}`"
            :title="`Hari ini, ${todayCalendar.full}${activePeriodLabel ? ` · Periode aktif: ${activePeriodLabel}` : ''}`"
          >
            <span class="tb-date-month" aria-hidden="true">{{ todayCalendar.month }}</span>
            <span class="tb-date-day" aria-hidden="true">{{ todayCalendar.day }}</span>
          </div>

          <!-- Switch Module Shortcut (Home Grid Icon) -->
          <button
            v-if="!isGatewayScreen"
            type="button"
            class="tb-icon-btn"
            title="Pilih Modul Awal (Penerimaan / Pengeluaran)"
            aria-label="Pilih Modul Awal"
            @click="backToModulePicker"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
              <rect x="14" y="14" width="7" height="7" rx="1.5" />
            </svg>
          </button>

          <!-- Notification Bell -->
          <div class="topbar-notif-wrap">
            <button
              type="button"
              class="tb-icon-btn"
              :class="{ 'is-open': notifDrawerOpen }"
              title="Pusat Notifikasi"
              aria-label="Pusat Notifikasi"
              aria-haspopup="dialog"
              :aria-expanded="notifDrawerOpen"
              @click.stop="openNotificationDrawer"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              <span v-if="unreadCount > 0" class="tb-notif-dot">{{ unreadCount > 9 ? '9+' : unreadCount }}</span>
            </button>

            <div v-if="notifDrawerOpen" class="tb-popover notif-popover" role="dialog" aria-label="Pusat Notifikasi">
              <div class="notif-head">
                <div class="notif-head-left">
                  <strong>Notifikasi</strong>
                  <span v-if="unreadCount > 0" class="notif-count-pill">{{ unreadCount }} belum dibaca</span>
                </div>
                <button
                  v-if="unreadCount > 0"
                  type="button"
                  class="pop-link-btn"
                  :disabled="markingAllRead"
                  @click="markAllNotificationsRead"
                >
                  {{ markingAllRead ? 'Menyimpan...' : 'Tandai semua dibaca' }}
                </button>
              </div>

              <div class="notif-tabs" role="tablist" aria-label="Filter Notifikasi">
                <button
                  type="button"
                  role="tab"
                  class="notif-tab-btn"
                  :class="{ active: notifFilter === 'action' }"
                  :aria-selected="notifFilter === 'action'"
                  @click="selectNotifTab('action')"
                >
                  Perlu aksi
                  <span v-if="actionUnreadCount > 0" class="notif-tab-cnt is-warn">{{ actionUnreadCount }}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="notif-tab-btn"
                  :class="{ active: notifFilter === 'history' }"
                  :aria-selected="notifFilter === 'history'"
                  @click="selectNotifTab('history')"
                >
                  Riwayat
                  <span v-if="historyUnreadCount > 0" class="notif-tab-cnt">{{ historyUnreadCount }}</span>
                </button>
              </div>

              <div v-if="notifWorkspaceOptions.length > 0" class="notif-ws-strip" role="group" aria-label="Filter modul">
                <button
                  v-for="opt in notifWorkspaceOptions"
                  :key="opt.key"
                  type="button"
                  class="notif-ws-chip"
                  :class="{ active: notifWorkspaceFilter === opt.key }"
                  @click="notifWorkspaceFilter = opt.key"
                >
                  {{ opt.label }}
                </button>
              </div>

              <button
                v-if="notifFilter === 'action' && auth.canAccessPengeluaran && pengeluaranActionCount >= 2"
                type="button"
                class="notif-queue-banner"
                @click="openPengeluaranQueueFromNotif"
              >
                <span>{{ pengeluaranActionCount }} tugas Pengeluaran menunggu tindakan</span>
                <strong>Buka Antrean</strong>
              </button>

              <div v-if="notifLoading" class="pop-empty">
                Memuat notifikasi...
              </div>
              <div v-else-if="notifError" class="pop-empty pop-error">
                <p>{{ notifError }}</p>
                <button type="button" class="pop-retry-btn" @click="loadNotifications(true)">Coba lagi</button>
              </div>
              <div v-else-if="filteredNotifications.length === 0" class="pop-empty">
                <span class="pop-empty-ico" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                    <polyline points="22 4 12 14.01 9 11.01" />
                  </svg>
                </span>
                <strong class="pop-empty-title">
                  {{
                    notifFilter === 'action'
                      ? 'Tidak ada tugas menunggu'
                      : hideReadHistory
                        ? 'Semua riwayat sudah dibaca'
                        : 'Belum ada riwayat'
                  }}
                </strong>
                <span class="pop-empty-sub">
                  {{
                    notifFilter === 'action'
                      ? 'Semua dokumen untuk peran Anda sudah beres saat ini.'
                      : hideReadHistory
                        ? 'Matikan filter di bawah jika ingin melihat riwayat yang sudah dibaca.'
                        : 'Pembaruan status dokumen dan pencairan akan muncul di sini.'
                  }}
                </span>
              </div>
              <div v-else class="pop-list">
                <div v-for="group in groupedNotifications" :key="group.label" class="notif-group">
                  <div class="notif-group-head">{{ group.label }}</div>
                  <button
                    v-for="n in group.items"
                    :key="n.id"
                    type="button"
                    class="notif-row"
                    :class="{ unread: !n.isRead }"
                    @click="handleNotificationClick(n)"
                  >
                    <span class="notif-dot" :class="`tone-${n.tone || 'neutral'}`" aria-hidden="true"></span>
                    <div class="notif-body">
                      <div class="notif-top">
                        <strong class="notif-title" :title="n.title">{{ n.title }}</strong>
                        <span class="notif-time" :title="formatDateTime(n.createdAt)">{{ formatRelativeTime(n.createdAt) }}</span>
                      </div>
                      <p class="notif-sub" :title="n.message">
                        <span class="notif-state" :class="`tone-${n.tone || 'neutral'}`">{{ n.badgeLabel || 'Info' }}</span>
                        <span v-if="workspaceTagLabel(n.workspace)" class="notif-ws-inline">· {{ workspaceTagLabel(n.workspace) }}</span>
                        <span v-if="n.message" class="notif-msg-inline">· {{ n.message }}</span>
                      </p>
                    </div>
                  </button>
                </div>
              </div>

              <div
                v-if="(notifFilter === 'history' && historyHasReadItems) || (notifFilter === 'action' && auth.canAccessPengeluaran && pengeluaranActionCount === 1)"
                class="notif-foot"
              >
                <button
                  v-if="notifFilter === 'history' && historyHasReadItems"
                  type="button"
                  class="pop-link-btn"
                  @click="hideReadHistory = !hideReadHistory"
                >
                  {{ hideReadHistory ? 'Tampilkan yang sudah dibaca' : 'Sembunyikan yang sudah dibaca' }}
                </button>
                <button
                  v-else-if="notifFilter === 'action' && auth.canAccessPengeluaran"
                  type="button"
                  class="pop-link-btn"
                  @click="openPengeluaranQueueFromNotif"
                >
                  Buka Antrean Tugas
                </button>
              </div>
            </div>
          </div>

          <!-- DropX User Profile Pill (Circular Avatar + Name + Emerald Shield Role) -->
          <div class="topbar-user-wrap">
            <button
              type="button"
              class="tb-user-pill"
              aria-label="Menu Pengguna"
              aria-haspopup="menu"
              :aria-expanded="profileMenuOpen"
              @click.stop="notifDrawerOpen = false; profileMenuOpen = !profileMenuOpen"
            >
              <span class="tb-avatar">{{ userInitials }}</span>
              <div class="tb-user-meta">
                <strong>{{ shortDisplayName }}</strong>
                <span class="tb-role-line">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                  {{ shortRoleName }}
                </span>
              </div>
              <svg class="tb-caret" :class="{ rotated: profileMenuOpen }" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>

            <div v-if="profileMenuOpen" class="tb-popover user-popover" role="menu" aria-label="Menu akun">
              <div class="user-pop-head">
                <span class="user-pop-avatar">{{ userInitials }}</span>
                <div class="user-pop-identity">
                  <strong>{{ shortDisplayName }}</strong>
                  <span class="user-pop-email">{{ auth.user?.email }}</span>
                </div>
              </div>
              <div class="user-pop-role-row">
                <span class="user-pop-role">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                  {{ auth.effectiveRoleName }}
                </span>
              </div>
              <div class="user-pop-actions">
                <button type="button" class="pop-menu-item" role="menuitem" @click="backToModulePicker(); profileMenuOpen = false">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="7" height="7" rx="1.5" />
                    <rect x="14" y="3" width="7" height="7" rx="1.5" />
                    <rect x="3" y="14" width="7" height="7" rx="1.5" />
                    <rect x="14" y="14" width="7" height="7" rx="1.5" />
                  </svg>
                  <span>Pilih Modul Awal</span>
                </button>
                <button
                  v-if="auth.hasAnyRole('SUPER_ADMIN')"
                  type="button"
                  class="pop-menu-item"
                  role="menuitem"
                  @click="router.push('/admin'); profileMenuOpen = false"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                  <span>Manajemen Akses</span>
                </button>
                <div class="user-pop-divider" role="separator"></div>
                <button type="button" class="pop-menu-item danger" role="menuitem" @click="handleLogout">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                    <polyline points="16 17 21 12 16 7" />
                    <line x1="21" y1="12" x2="9" y2="12" />
                  </svg>
                  <span>Keluar dari Sistem</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </header>

      <!-- Access Denied Floating Toast -->
      <div v-if="auth.accessDeniedAlert?.show" class="access-toast" role="alert">
        <div>
          <strong>Akses Dibatasi</strong>
          <span>Peran {{ auth.accessDeniedAlert.roleName }} tidak memiliki izin ke {{ auth.accessDeniedAlert.moduleName }}.</span>
        </div>
        <button type="button" class="toast-x" aria-label="Tutup pesan" @click="auth.dismissAccessDenied()">&times;</button>
      </div>

      <!-- Main Workspace Canvas -->
      <main id="main-content" class="dropx-content" :class="{ 'no-pad': isGatewayScreen }">
        <!-- DropX Breadcrumb INSIDE <main> right above Page H1 -->
        <nav v-if="!isGatewayScreen" class="dropx-breadcrumb" aria-label="Breadcrumb">
          <button
            type="button"
            class="bc-home"
            title="Pilih Modul Awal"
            aria-label="Beranda Modul"
            @click="backToModulePicker"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              <polyline points="9 22 9 12 15 12 15 22" />
            </svg>
          </button>
          <template v-for="(crumb, idx) in breadcrumbItems" :key="crumb.label + idx">
            <span class="bc-sep" aria-hidden="true">&rsaquo;</span>
            <button
              v-if="crumb.to && idx < breadcrumbItems.length - 1"
              type="button"
              class="bc-link"
              @click="router.push(crumb.to)"
            >
              {{ crumb.label }}
            </button>
            <span v-else :class="idx === breadcrumbItems.length - 1 ? 'bc-current' : 'bc-group'">{{ crumb.label }}</span>
          </template>
        </nav>

        <router-view />
      </main>
    </div>

    <AppLauncherModal :is-open="appLauncherOpen" @close="appLauncherOpen = false" />
    <OmnisearchModal :is-open="cmdPaletteOpen" @close="cmdPaletteOpen = false" @open-launcher="appLauncherOpen = true" />
  </div>
</template>

<style scoped>
.dropx-shell {
  display: flex;
  min-height: 100vh;
  background: #f5f7f9;
  color: #172c42;
}

/* ==================== LEFT SIDEBAR (EXACT DROPX 252px / 60px) ==================== */
.dropx-sidebar {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  width: 252px;
  background: #ffffff;
  border-right: 1px solid #e5e7eb;
  display: flex;
  flex-direction: column;
  z-index: 40;
  transition: width 200ms cubic-bezier(0.4, 0, 0.2, 1), transform 200ms cubic-bezier(0.4, 0, 0.2, 1);
}

.dropx-shell.is-collapsed .dropx-sidebar {
  width: 60px;
}

/* Pure White 69px Brand Header aligned flush with 69px Topbar */
.sb-brand {
  height: 69px;
  padding: 0 16px;
  background: #ffffff;
  border-bottom: 1px solid #e5e7eb;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}

.dropx-shell.is-collapsed .sb-brand {
  padding: 0 12px;
  justify-content: center;
}

.sb-brand-btn,
.gw-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}

.gw-brand {
  cursor: default;
}

.sb-logo-img {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  object-fit: contain;
  flex-shrink: 0;
}

.sb-brand-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.sb-brand-text strong {
  font-size: 15px;
  font-weight: 700;
  color: #111827;
  line-height: 1.1;
  letter-spacing: -0.02em;
}

.sb-brand-text span {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.16em;
  color: #6b7280;
  text-transform: uppercase;
  margin-top: 2px;
}

.sb-mobile-close {
  display: none;
  border: 1px solid #e5e7eb;
  background: #f9fafb;
  color: #374151;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  font-size: 18px;
  cursor: pointer;
}

/* Scrollable Navigation Tree */
.sb-nav {
  flex: 1;
  overflow-y: auto;
  padding: 16px 12px 24px;
}

.dropx-shell.is-collapsed .sb-nav {
  padding: 14px 8px;
}

.sb-section {
  margin-top: 20px;
}

.sb-section.is-first {
  margin-top: 0;
}

.sb-section-title {
  margin: 0 0 6px;
  padding: 0 12px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: #6b7280;
}

.sb-list,
.sb-sublist {
  list-style: none;
  margin: 0;
  padding: 0;
}

.sb-li {
  margin-bottom: 2px;
}

.sb-item {
  width: 100%;
  height: 38px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #374151;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  line-height: 19.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  transition: background 150ms ease, color 150ms ease;
}

.dropx-shell.is-collapsed .sb-item {
  padding: 0;
  justify-content: center;
  width: 42px;
  margin: 0 auto;
}

.sb-item:hover {
  background: #f3f4f6;
  color: #111827;
}

.sb-item.active {
  background: #153a60;
  color: white;
  border-radius: 9px;
}
.sb-item.active .sb-ico { color: #ffda70; }
.sb-item.active .sb-chevron { color: #c6d7e7; }
.sb-item.active:focus-visible { outline-offset: 2px; }
.dropx-shell.is-gateway { background:#f8f9f9; }
.dropx-shell.is-gateway .dropx-topbar { padding-inline:max(24px, calc((100vw - 1360px) / 2)); }


.sb-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.sb-label {
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-chevron {
  color: #9ca3af;
  flex-shrink: 0;
  transition: transform 160ms ease;
}

.sb-chevron.rotated {
  transform: rotate(180deg);
}

.sb-badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9999px;
  background: #f59e0b;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

/* Subtle Tree Submenu with Crisp 13.5px Micro-Icons & Soft Active Pill */
.sb-sublist {
  margin: 3px 0 6px 19px;
  padding-left: 10px;
  border-left: 1px solid #e5e7eb;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sb-subitem {
  width: 100%;
  height: 34px;
  padding: 0 9px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #6b7280;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  line-height: 18px;
  font-weight: 400;
  text-align: left;
  cursor: pointer;
  transition: color 140ms ease, background 140ms ease;
}

.sb-subico {
  width: 14px;
  height: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #9ca3af;
  flex-shrink: 0;
  transition: color 140ms ease;
}

.sb-sublabel {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-subitem:hover {
  color: #111827;
  background: #f3f4f6;
}

.sb-subitem:hover .sb-subico {
  color: #4b5563;
}

.sb-subitem.active {
  color: #034693;
  font-weight: 500;
  background: rgba(3, 70, 147, 0.08);
}

.sb-subitem.active .sb-subico {
  color: #034693;
}

/* ==================== MAIN COLUMN + FROSTED 69px TOPBAR ==================== */
.dropx-main-col {
  flex: 1;
  min-width: 0;
  margin-left: 252px;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  transition: margin-left 200ms cubic-bezier(0.4, 0, 0.2, 1);
}

.dropx-shell.is-collapsed .dropx-main-col {
  margin-left: 60px;
}

.dropx-shell.is-gateway .dropx-main-col {
  margin-left: 0;
}

.dropx-topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  height: 69px;
  padding: 0 24px;
  background: rgba(255, 255, 255, 0.85);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid rgba(229, 231, 235, 0.85);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.tb-icon-btn {
  position: relative;
  width: 36px;
  height: 36px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: #6b7280;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;

  transition: border-color 150ms ease, background 150ms ease, color 150ms ease;
}

.tb-icon-btn:hover,
.tb-icon-btn.is-open {
  border-color: #cddbe8;
  background: #f2f6fa;
  color: #104f94;
}

.mobile-only {
  display: none;
}

.tb-menu-btn {
  min-height: 44px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid #d1d5db;
  background: #ffffff;
  color: #111827;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.tb-menu-btn:active {
  background: #f3f4f6;
}

.tb-search-bar {
  min-width: 0;
  width: 100%;
  max-width: 480px;
  height: 40px;
  padding: 0 12px;
  border-radius: 9px;
  border: 1px solid #e5e7eb;
  background: #f9fafb;
  color: #6b7280;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  cursor: pointer;

  transition: border-color 150ms ease, background 150ms ease;
}

.tb-search-bar:hover {
  border-color: #d1d5db;
  background: #ffffff;
}

.tb-search-text {
  flex: 1;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tb-kbd {
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
  font-feature-settings: 'tnum' 1;
  font-size: 11px;
  font-weight: 500;
  padding: 2px 6px;
  border-radius: 5px;
  background: #f3f4f6;
  border: 1px solid #e5e7eb;
  color: #6b7280;
}

.tb-date-tile {
  width: 32px;
  height: 34px;
  margin-right: 4px;
  border: 1px solid #cddbe8;
  border-radius: 7px;
  background: #ffffff;
  overflow: hidden;
  display: inline-flex;
  flex-direction: column;
  flex-shrink: 0;
  box-shadow: 0 1px 2px rgba(21, 59, 97, 0.06);
  font-family: var(--font-sans);
  font-variant-numeric: tabular-nums;
}

.tb-date-month {
  height: 12px;
  background: #153b61;
  color: #ffffff;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}

.tb-date-day {
  flex: 1;
  color: #153b61;
  font-size: 13px;
  font-weight: 650;
  line-height: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}

.tb-notif-dot {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  border-radius: 9999px;
  background: #ef4444;
  color: #ffffff;
  font-size: 10px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 2px solid #ffffff;
}

/* DropX User Pill */
.topbar-notif-wrap,
.topbar-user-wrap {
  position: relative;
}

.tb-user-pill {
  height: 36px;
  padding: 0 10px 0 6px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  color: #111827;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;

  transition: border-color 150ms ease, background 150ms ease;
}

.tb-user-pill:hover,
.tb-user-pill[aria-expanded="true"] {
  border-color: #d1d5db;
  background: #ffffff;
}

.tb-caret {
  color: #7a8da0;
  transition: transform 150ms ease;
}

.tb-caret.rotated {
  transform: rotate(180deg);
}

.tb-avatar {
  width: 32px;
  height: 32px;
  border-radius: 9999px;
  background: #153b61;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.tb-user-meta {
  display: flex;
  flex-direction: column;
  text-align: left;
  line-height: 1.15;
}

.tb-user-meta strong {
  font-size: 12.5px;
  font-weight: 600;
  color: #111827;
  white-space: nowrap;
}

.tb-role-line {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  font-weight: 450;
  color: #52667b;
  white-space: nowrap;
}

/* Popovers */
.tb-popover {
  position: absolute;
  right: 0;
  top: calc(100% + 8px);
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  box-shadow: 0 10px 30px -6px rgba(0, 0, 0, 0.14), 0 2px 6px -2px rgba(0, 0, 0, 0.06);
  z-index: 60;
  overflow: hidden;
}

.notif-popover {
  width: min(416px, calc(100vw - 20px));
  border-color: #dce3e9;
  border-radius: 12px;
  box-shadow: 0 18px 40px -12px rgba(15, 42, 74, 0.2), 0 4px 12px -4px rgba(15, 42, 74, 0.08);
  overflow: hidden;
}

.user-popover {
  width: min(288px, calc(100vw - 24px));
  border-color: #dce3e9;
  border-radius: 14px;
  box-shadow: 0 18px 40px -12px rgba(15, 42, 74, 0.22), 0 4px 12px -4px rgba(15, 42, 74, 0.08);
}

.notif-head {
  padding: 12px 14px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.notif-head-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.notif-head-left strong {
  font-size: 13.5px;
  font-weight: 600;
  color: #142f4b;
  letter-spacing: -0.01em;
}

.notif-count-pill {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 7px;
  border-radius: 9999px;
  background: #edf4fc;
  color: #104f94;
  font-size: 10.5px;
  font-weight: 600;
}

.notif-tabs {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 14px;
  border-bottom: 1px solid #e8edf2;
}

.notif-tab-btn {
  position: relative;
  height: 34px;
  padding: 0;
  border: none;
  background: transparent;
  color: #6a7f93;
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  white-space: nowrap;
  transition: color 140ms ease;
}

.notif-tab-btn:hover:not(.active) {
  color: #142f4b;
}

.notif-tab-btn.active {
  color: #142f4b;
  font-weight: 600;
}

.notif-tab-btn.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: #153b61;
}

.notif-tab-btn:focus-visible,
.pop-link-btn:focus-visible,
.notif-row:focus-visible {
  outline: 2px solid #146aca;
  outline-offset: -2px;
}

.notif-tab-cnt {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  height: auto;
  padding: 0;
  border-radius: 0;
  background: transparent;
  color: #8a9bad;
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.notif-tab-btn.active .notif-tab-cnt {
  background: transparent;
  color: #104f94;
}

.notif-tab-cnt.is-warn {
  background: transparent;
  color: #95610f;
}

.pop-link-btn {
  border: none;
  background: transparent;
  color: #104f94;
  font-size: 11.5px;
  font-weight: 550;
  padding: 4px 7px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 120ms ease;
}

.pop-link-btn:hover:not(:disabled) {
  background: #eef4fb;
}

.pop-link-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.pop-empty {
  padding: 30px 20px;
  text-align: center;
  font-size: 12px;
  color: #51657c;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.pop-empty-ico {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: #edf4fc;
  color: #104f94;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 4px;
}

.pop-empty-title {
  font-size: 12.5px;
  font-weight: 600;
  color: #142f4b;
}

.pop-empty-sub {
  font-size: 11.5px;
  color: #6a7f93;
  line-height: 1.45;
}

.pop-error p {
  margin: 0 0 8px;
  color: #dc2626;
}

.pop-retry-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 7px;
  border: 1px solid #d1d5db;
  background: #ffffff;
  color: #111827;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.pop-retry-btn:hover {
  background: #f9fafb;
}

.pop-list {
  max-height: 400px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: #cfd8e3 transparent;
}

.pop-list::-webkit-scrollbar {
  width: 8px;
}

.pop-list::-webkit-scrollbar-track {
  background: transparent;
}

.pop-list::-webkit-scrollbar-thumb {
  background: #d3dce6;
  border-radius: 9999px;
  border: 2px solid #ffffff;
}

.pop-list::-webkit-scrollbar-thumb:hover {
  background: #b9c6d4;
}

.notif-ws-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid #eef2f6;
  background: #fafcfe;
  overflow-x: auto;
}

.notif-ws-chip {
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid #dce3e9;
  background: #ffffff;
  color: #51657c;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.notif-ws-chip:hover:not(.active) {
  background: #f2f6fa;
  color: #142f4b;
}

.notif-ws-chip.active {
  background: #153b61;
  border-color: #153b61;
  color: #ffffff;
  font-weight: 600;
}

.notif-ws-chip:focus-visible,
.notif-queue-banner:focus-visible {
  outline: 2px solid #104f94;
  outline-offset: -2px;
}

.notif-queue-banner {
  width: 100%;
  border: none;
  border-bottom: 1px solid #dce3e9;
  background: #f2f7fd;
  padding: 9px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: #142f4b;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease;
}

.notif-queue-banner:hover {
  background: #e8f1fb;
}

.notif-queue-banner strong {
  color: #104f94;
  font-weight: 600;
  white-space: nowrap;
}

.notif-group-head {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 6px 14px;
  background: #f8fafc;
  border-bottom: 1px solid #eef2f6;
  font-size: 11px;
  font-weight: 600;
  color: #51657c;
}

.notif-row {
  width: 100%;
  min-height: 52px;
  border: none;
  border-bottom: 1px solid #eef2f6;
  background: #ffffff;
  padding: 10px 14px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  transition: background 120ms ease;
}

.notif-row:last-child {
  border-bottom: none;
}

.notif-row:hover {
  background: #f7fafd;
}

.notif-row.unread {
  background: #f4f8fe;
}

.notif-row.unread:hover {
  background: #ebf3fc;
}

.notif-dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  flex-shrink: 0;
  margin-top: 5px;
}

.notif-dot.tone-action {
  background: #104f94;
}

.notif-dot.tone-warning {
  background: #b45309;
}

.notif-dot.tone-danger {
  background: #b42318;
}

.notif-dot.tone-success {
  background: #15803d;
}

.notif-dot.tone-neutral {
  background: #94a3b8;
}

.notif-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.notif-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.notif-title {
  font-size: 12.5px;
  font-weight: 500;
  color: #142f4b;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.notif-row.unread .notif-title {
  font-weight: 600;
}

.notif-time {
  font-size: 11px;
  color: #51657c;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.notif-sub {
  margin: 0;
  font-size: 11.5px;
  color: #51657c;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.notif-state {
  font-weight: 600;
}

.notif-state.tone-action {
  color: #104f94;
}

.notif-state.tone-warning {
  color: #9a4708;
}

.notif-state.tone-danger {
  color: #b42318;
}

.notif-state.tone-success {
  color: #166534;
}

.notif-state.tone-neutral {
  color: #51657c;
}

.notif-ws-inline,
.notif-msg-inline {
  margin-left: 4px;
}

.notif-foot {
  padding: 7px 14px;
  border-top: 1px solid #eef2f6;
  background: #fafcfe;
  display: flex;
  align-items: center;
  justify-content: center;
}

.user-pop-head {
  padding: 14px 14px 10px;
  display: flex;
  align-items: center;
  gap: 10px;
}

.user-pop-avatar {
  width: 36px;
  height: 36px;
  border-radius: 9999px;
  background: #153b61;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.user-pop-identity {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.user-pop-identity strong {
  font-size: 13.5px;
  font-weight: 600;
  color: #142f4b;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.user-pop-email {
  font-size: 11.5px;
  color: #617083;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.user-pop-role-row {
  padding: 0 14px 12px;
  border-bottom: 1px solid #e8edf2;
}

.user-pop-role {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  background: #edf4fc;
  color: #104f94;
  font-size: 11px;
  font-weight: 550;
  line-height: 1.3;
}

.user-pop-role svg {
  color: #146aca;
  flex-shrink: 0;
}

.user-pop-actions {
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.pop-menu-item {
  width: 100%;
  min-height: 36px;
  border: none;
  background: transparent;
  color: #253d54;
  padding: 8px 9px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 9px;
  transition: background 120ms ease, color 120ms ease;
}

.pop-menu-item svg {
  color: #6a7f93;
  flex-shrink: 0;
  transition: color 120ms ease;
}

.pop-menu-item:hover {
  background: #f2f6fa;
  color: #142f4b;
}

.pop-menu-item:hover svg {
  color: #104f94;
}

.pop-menu-item:focus-visible {
  outline: 2px solid #146aca;
  outline-offset: -2px;
}

.pop-menu-item.danger {
  color: #b42318;
}

.pop-menu-item.danger svg {
  color: #c0554d;
}

.pop-menu-item.danger:hover {
  background: #fef1ef;
  color: #a41d13;
}

.pop-menu-item.danger:hover svg {
  color: #b42318;
}

.user-pop-divider {
  height: 1px;
  margin: 5px 4px;
  background: #e8edf2;
}

/* ==================== MAIN CONTENT + IN-MAIN BREADCRUMB ==================== */
.dropx-content {
  flex: 1;
  padding: 20px clamp(22px, 2.1vw, 40px) 36px;
  min-width: 0;
}

.dropx-content.no-pad {
  padding: 0;
}

.dropx-breadcrumb {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 18px;
  font-size: 12px;
  color: #617083;
}

.bc-home {
  border: none;
  background: transparent;
  color: #6b7280;
  padding: 0;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}

.bc-home:hover {
  color: #111827;
}

.bc-sep {
  color: #9ca3af;
}

.bc-link {
  border: none;
  background: transparent;
  padding: 0;
  color: #6b7280;
  font-size: 13px;
  cursor: pointer;
}

.bc-link:hover {
  color: #034693;
}

.bc-current {
  color: #111827;
  font-weight: 500;
}

/* Access Denied Toast */
.access-toast {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 90;
  background: #111827;
  color: #ffffff;
  border-radius: 10px;
  padding: 12px 16px;
  display: flex;
  align-items: center;
  gap: 14px;
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.2);
  max-width: 420px;
}

.access-toast div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
}

.access-toast strong {
  font-size: 13px;
}

.toast-x {
  border: none;
  background: transparent;
  color: #9ca3af;
  font-size: 18px;
  cursor: pointer;
}

.sb-mobile-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(17, 24, 39, 0.45);
  z-index: 38;
}

@media (max-width: 1024px) {
  .dropx-sidebar {
    transform: translateX(-100%);
    width: min(296px, 86vw) !important;
  }
  .dropx-sidebar.is-mobile-open {
    transform: translateX(0);
    box-shadow: 0 18px 40px rgba(17, 24, 39, 0.22);
  }
  .dropx-main-col,
  .dropx-shell.is-collapsed .dropx-main-col {
    margin-left: 0;
  }
  .desktop-only {
    display: none;
  }
  .mobile-only {
    display: inline-flex;
  }
  .sb-mobile-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 44px;
    min-height: 44px;
  }
  .sb-nav {
    padding-bottom: max(24px, env(safe-area-inset-bottom));
  }
  .sb-item {
    min-height: 44px;
    font-size: 14px;
  }
  .sb-subitem {
    min-height: 42px;
    font-size: 13px;
  }
  .dropx-topbar {
    height: 60px;
    padding: 0 12px;
    gap: 8px;
  }
  .tb-icon-btn {
    min-width: 44px;
    min-height: 44px;
  }
  .tb-user-pill {
    min-height: 44px;
    padding: 0 8px;
  }
  .tb-search-bar {
    min-height: 44px;
    min-width: 0;
    padding: 0 10px;
  }
  .tb-kbd {
    display: none;
  }
  .dropx-content {
    padding: 14px 14px max(28px, env(safe-area-inset-bottom));
  }
  .tb-date-tile,
  .tb-user-meta {
    display: none;
  }
}

@media (max-width: 640px) {
  .dropx-topbar {
    height: 56px;
  }
  .topbar-right {
    gap: 6px;
  }
  .tb-search-text {
    font-size: 13px;
  }
  .dropx-breadcrumb {
    flex-wrap: wrap;
    row-gap: 4px;
    font-size: 12.5px;
  }
}
@media (max-width: 640px) {
  .dropx-shell.is-gateway .dropx-topbar { padding:0 14px; }
  .topbar-left { gap:6px; }
  .tb-search-bar { min-width:44px; width:44px; justify-content:center; }
  .tb-search-text { display:none; }
  .tb-user-pill { padding:0 4px; gap:4px; }
  .topbar-right { gap:1px; }
  .tb-notif-dot { top:1px; right:0; }
  .notif-popover { position:fixed; top:62px; left:10px; right:10px; width:auto; }
  .tb-menu-btn { border:none; background:transparent; padding:0 6px; }
}
@media (max-width: 370px) {
  .tb-menu-btn span,.gw-brand .sb-brand-text span { display:none; }
  .tb-menu-btn { justify-content:center; min-width:44px; }
  .gw-brand .sb-logo-img { width:26px; }
  .gw-brand .sb-brand-text strong { font-size:13px; }
}
</style>
