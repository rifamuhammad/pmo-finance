import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import AppShell from '../layouts/AppShell.vue';
import LoginView from '../modules/LoginView.vue';
import AppsLauncherView from '../modules/AppsLauncherView.vue';
import DashboardView from '../modules/DashboardView.vue';
import ApprovalsView from '../modules/ApprovalsView.vue';
import BudgetsView from '../modules/BudgetsView.vue';
import ProcurementView from '../modules/ProcurementView.vue';
import RevenueCashierView from '../modules/RevenueCashierView.vue';
import PenerimaanPembukuanView from '../modules/PenerimaanPembukuanView.vue';
import PenerimaanLaporanView from '../modules/PenerimaanLaporanView.vue';
import BlockGrantPage from '../modules/blockgrant/BlockGrantPage.vue';
import CostRequestPage from '../modules/costrequest/CostRequestPage.vue';
import AnggaranPage from '../modules/budget/AnggaranPage.vue';
import PengadaanPage from '../modules/costrequest/PengadaanPage.vue';
import PencatatanPage from '../modules/costrequest/PencatatanPage.vue';
import ExpenseReportPage from '../modules/expensereport/ExpenseReportPage.vue';
import PengeluaranMasterView from '../modules/PengeluaranMasterView.vue';
import PenerimaanMasterView from '../modules/PenerimaanMasterView.vue';
import ReconciliationView from '../modules/ReconciliationView.vue';
import AccountingView from '../modules/AccountingView.vue';
import ReportsStrategyView from '../modules/ReportsStrategyView.vue';
import FinancialStatementsPage from '../modules/laporan/FinancialStatementsPage.vue';
import BukuPajakPage from '../modules/laporan/BukuPajakPage.vue';
import BukuBesarPage from '../modules/laporan/BukuBesarPage.vue';
import SiklusAkuntansiPage from '../modules/laporan/SiklusAkuntansiPage.vue';
import DaftarJurnalPage from '../modules/laporan/DaftarJurnalPage.vue';
import RingkasanPengeluaranPage from '../modules/costrequest/RingkasanPengeluaranPage.vue';
import AntreanTugasPage from '../modules/costrequest/AntreanTugasPage.vue';
import AdminAuditView from '../modules/AdminAuditView.vue';
import AssetsView from '../modules/AssetsView.vue';
import HrisView from '../modules/HrisView.vue';

export const router = createRouter({
  history: createWebHistory(),
  scrollBehavior() {
    return { top: 0 };
  },
  routes: [
    {
      path: '/login',
      name: 'login',
      component: LoginView,
      meta: { public: true, title: 'Login Pengguna' },
    },
    {
      path: '/',
      component: AppShell,
      children: [
        {
          path: '',
          name: 'apps-launcher',
          component: AppsLauncherView,
          meta: { title: 'Pilih Modul Keuangan' },
        },
        {
          path: 'apps',
          redirect: '/',
        },
        {
          path: 'dashboard',
          name: 'dashboard',
          component: DashboardView,
          meta: { title: 'Dashboard Keuangan' },
        },
        {
          path: 'approvals',
          name: 'approvals',
          component: ApprovalsView,
          meta: { title: 'Antrean Persetujuan', permission: 'approval:view' },
        },
        {
          // Dana Block Grant (per triwulan), dipisah dari Rekonsiliasi Bulanan. Keduanya di bawah menu Rekonsiliasi Bank.
          path: 'pengeluaran/block-grant',
          name: 'pengeluaran-block-grant',
          component: BlockGrantPage,
          meta: { title: 'Dana Block Grant', permission: 'blockgrant:view' },
        },
        // FIN-55: halaman awal dan antrean Pengeluaran sesuai alur baru. Semua role Pengeluaran boleh membuka, isinya disaring di API.
        { path: 'pengeluaran/ringkasan', name: 'pengeluaran-ringkasan', component: RingkasanPengeluaranPage, meta: { title: 'Ringkasan Pengeluaran' } },
        { path: 'pengeluaran/antrean', name: 'pengeluaran-antrean', component: AntreanTugasPage, meta: { title: 'Antrean Tugas' } },
        {
          // FIN-25: pengajuan kebutuhan cost dari pos DRAUK unit.
          path: 'pengeluaran/pengajuan',
          name: 'pengeluaran-pengajuan',
          component: CostRequestPage,
          meta: { title: 'Pengajuan Cost', permission: 'costrequest:view' },
        },
        {
          // FIN-26: Purchasing, Cost Control, Manager Keuangan, dan GM PMO memproses pengajuan yang disetujui unit.
          path: 'pengeluaran/pengadaan',
          name: 'pengeluaran-pengadaan',
          component: PengadaanPage,
          meta: { title: 'Pengadaan', permission: 'procurement:view' },
        },
        {
          // FIN-27: Bendahara mencatat pembayaran pengadaan yang sudah disahkan GM.
          path: 'pengeluaran/pencatatan',
          name: 'pengeluaran-pencatatan',
          component: PencatatanPage,
          meta: { title: 'Pembayaran', permission: 'procurement:finalize' },
        },
        // FIN-48: modul Laporan Keuangan. Memakai halaman yang sudah ada di path /laporan.
        { path: 'laporan/realisasi', name: 'laporan-realisasi', component: ExpenseReportPage, meta: { title: 'Realisasi Anggaran', permission: 'expense:view' } },
        { path: 'laporan/keuangan', name: 'laporan-keuangan', component: FinancialStatementsPage, meta: { title: 'Laporan Keuangan', permission: 'report:view' } },
        // FIN-54: Buku Pajak. Izin dicek di API (report:view, accounting:view, atau procurement:finalize).
        { path: 'laporan/buku-pajak', name: 'laporan-buku-pajak', component: BukuPajakPage, meta: { title: 'Buku Pajak' } },
        { path: 'laporan/jurnal', name: 'laporan-jurnal', component: DaftarJurnalPage, meta: { title: 'Daftar Jurnal', permission: 'accounting:view' } },
        { path: 'laporan/siklus-akuntansi', name: 'laporan-siklus-akuntansi', component: SiklusAkuntansiPage, meta: { title: 'Siklus Akuntansi', permission: 'accounting:view' } },
        { path: 'laporan/buku-besar', name: 'laporan-buku-besar', component: BukuBesarPage, meta: { title: 'Buku Besar', permission: 'accounting:view' } },
        { path: 'laporan/aset', name: 'laporan-aset', component: AssetsView, meta: { title: 'Aset Tetap', permission: 'accounting:view' } },
        { path: 'laporan/penggajian', name: 'laporan-penggajian', component: HrisView, meta: { title: 'Penggajian', permission: 'admin:view' } },
        {
          // FIN-28: ringkasan DRAUK terhadap realisasi dan riwayat pengeluaran.
          path: 'pengeluaran/laporan',
          name: 'pengeluaran-laporan',
          component: ExpenseReportPage,
          meta: { title: 'Riwayat dan Laporan', permission: 'expense:view' },
        },
        {
          // FIN-24: Anggaran mengikuti DRAUK dan dana block grant yang dibagi Bendahara.
          path: 'budgets',
          name: 'budgets',
          component: AnggaranPage,
          meta: { title: 'Ringkasan DRAUK', permission: 'budget:view' },
        },
        {
          // Bendahara mengimpor DRAUK dan membagi dana block grant ke unit. Manager Unit mengecek dana yang masuk.
          path: 'budgets/alokasi',
          name: 'budgets-alokasi',
          component: AnggaranPage,
          meta: { title: 'Alokasi Dana', permission: 'allocation:view', view: 'alokasi' },
        },
        {
          // Daftar dokumen anggaran, revisi Semula-Menjadi, dan ekspor format PBI.
          path: 'budgets/dokumen',
          name: 'budgets-dokumen',
          component: BudgetsView,
          meta: { title: 'Dokumen Anggaran', permission: 'budget:view' },
        },
        {
          path: 'procurement',
          name: 'procurement',
          component: ProcurementView,
          meta: { title: 'Tagihan Langsung', permission: 'procurement:view' },
        },
        {
          path: 'revenue',
          name: 'revenue',
          component: RevenueCashierView,
          meta: { title: 'Transaksi Penerimaan', permission: 'revenue:view' },
        },
        {
          path: 'penerimaan/pembukuan',
          name: 'penerimaan-pembukuan',
          component: PenerimaanPembukuanView,
          meta: { title: 'Pembukuan Penerimaan', permission: 'revenue:view' },
        },
        {
          path: 'penerimaan/laporan',
          name: 'penerimaan-laporan',
          component: PenerimaanLaporanView,
          meta: { title: 'Laporan Penerimaan', permission: 'revenue:view' },
        },
        {
          // Izin dicek per bagian di dalam halaman (unit, vendor, akun beban, rekening bank).
          path: 'pengeluaran/master/:section?',
          name: 'pengeluaran-master',
          component: PengeluaranMasterView,
          meta: { title: 'Master Pengeluaran' },
        },
        {
          path: 'penerimaan/master/:section?',
          name: 'penerimaan-master',
          component: PenerimaanMasterView,
          meta: { title: 'Master Penerimaan', permission: 'revenue:view' },
        },
        {
          path: 'cashier',
          redirect: '/revenue',
        },
        {
          path: 'reconciliation',
          name: 'reconciliation',
          component: ReconciliationView,
          meta: { title: 'Rekonsiliasi Bank', permission: 'reconciliation:view' },
        },
        {
          path: 'accounting',
          name: 'accounting',
          component: AccountingView,
          meta: { title: 'Buku Besar', permission: 'accounting:view' },
        },
        {
          // Uang Persediaan (GUP/TUP) dikelola di luar aplikasi sejak Iterasi 1. Link lama diarahkan ke Tagihan Langsung.
          path: 'petty-cash',
          redirect: '/procurement',
        },
        {
          path: 'assets',
          name: 'assets',
          component: AssetsView,
          meta: { title: 'Aset Tetap', permission: 'accounting:view' },
        },
        {
          path: 'inventaris',
          redirect: '/assets',
        },
        {
          path: 'fixed-assets',
          redirect: '/assets',
        },
        {
          path: 'hris',
          name: 'hris',
          component: HrisView,
          meta: { title: 'Penggajian', permission: 'admin:view' },
        },
        {
          path: 'payroll',
          redirect: '/hris',
        },
        {
          path: 'sdm',
          redirect: '/hris',
        },
        {
          path: 'tax-submission',
          redirect: '/procurement',
        },
        {
          path: 'uang-persediaan',
          redirect: '/procurement',
        },
        {
          path: 'gup',
          redirect: '/procurement',
        },
        {
          path: 'reports',
          name: 'reports',
          component: ReportsStrategyView,
          meta: { title: 'Laporan Keuangan', permission: 'report:view' },
        },
        {
          path: 'admin',
          name: 'admin',
          component: AdminAuditView,
          meta: { title: 'Manajemen Akses', permission: 'admin:view' },
        },
      ],
    },
  ],
});

router.beforeEach(async (to) => {
  const auth = useAuthStore();
  if (to.meta.public) {
    if (auth.isAuthenticated) {
      return { path: '/' };
    }
    return true;
  }

  if (!auth.token) {
    return { path: '/login' };
  }

  if (!auth.user) {
    await auth.fetchMe();
    if (!auth.user) {
      return { path: '/login' };
    }
  }

  const requiredPerm = to.meta.permission as string | undefined;
  if (requiredPerm && !auth.hasPermission(requiredPerm)) {
    auth.triggerAccessDenied(String(to.meta.title || 'Modul'));
    return { path: '/' };
  }

  return true;
});
