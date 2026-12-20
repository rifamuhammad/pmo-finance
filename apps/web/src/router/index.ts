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
import RekapSumberBayarView from '../modules/RekapSumberBayarView.vue';
import LaporanPeriodikView from '../modules/LaporanPeriodikView.vue';
import SelisihRekonsiliasiView from '../modules/SelisihRekonsiliasiView.vue';
import PenerimaanMasterView from '../modules/PenerimaanMasterView.vue';
import PenerimaanTargetView from '../modules/PenerimaanTargetView.vue';
import ReconciliationView from '../modules/ReconciliationView.vue';
import AccountingView from '../modules/AccountingView.vue';
import ReportsStrategyView from '../modules/ReportsStrategyView.vue';
import MasterUnitBisnisView from '../modules/MasterUnitBisnisView.vue';
import MasterRekeningBankView from '../modules/MasterRekeningBankView.vue';
import AdminAuditView from '../modules/AdminAuditView.vue';
import PettyCashView from '../modules/PettyCashView.vue';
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
          path: 'budgets',
          name: 'budgets',
          component: BudgetsView,
          meta: { title: 'Anggaran', permission: 'budget:view' },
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
          meta: { title: 'Transaksi Pendapatan', permission: 'revenue:view' },
        },
        {
          path: 'penerimaan/pembukuan',
          name: 'penerimaan-pembukuan',
          component: PenerimaanPembukuanView,
          meta: { title: 'Pembukuan Pendapatan', permission: 'revenue:view' },
        },
        {
          path: 'penerimaan/laporan',
          name: 'penerimaan-laporan',
          component: PenerimaanLaporanView,
          meta: { title: 'Laporan Pendapatan', permission: 'revenue:view' },
        },
        {
          // FIN-36 Laporan periodik dan target vs realisasi
          path: 'penerimaan/laporan/periodik',
          name: 'penerimaan-laporan-periodik',
          component: LaporanPeriodikView,
          meta: { title: 'Laporan Periodik', permission: 'revenuereport:view' },
        },
        {
          // FIN-31 Rekap per tanggal dan per sumber bayar (Bendahara)
          path: 'penerimaan/laporan/rekap-sumber',
          name: 'penerimaan-rekap-sumber',
          component: RekapSumberBayarView,
          meta: { title: 'Rekap per Sumber Bayar', permission: 'revenuerecap:view' },
        },
        {
          // Pendapatan: upload dan daftar mutasi rekening koran (tanpa panel rekonsiliasi)
          path: 'penerimaan/mutasi-bank',
          name: 'penerimaan-mutasi-bank',
          component: ReconciliationView,
          meta: { title: 'Mutasi Bank', permission: 'reconciliation:view', mutasiOnly: true },
        },
        {
          // Pendapatan: rekonsiliasi tiga sumber Buku Harian (Bendahara)
          path: 'penerimaan/rekonsiliasi',
          name: 'penerimaan-rekonsiliasi',
          component: () => import('../modules/RekonsiliasiPenerimaanView.vue'),
          meta: { title: 'Rekonsiliasi Pendapatan', permission: 'revenue:reconcile' },
        },
        {
          // FIN-71 City Ledger: pencatatan pemakaian Internal UT (Satker) dan penyelesaiannya
          path: 'penerimaan/city-ledger',
          name: 'penerimaan-city-ledger',
          component: () => import('../modules/CityLedgerView.vue'),
          meta: { title: 'City Ledger Internal UT', permission: 'revenue:view' },
        },
        {
          // FIN-33 Pencatatan Selisih (Bendahara dan Manajer Unit)
          path: 'penerimaan/selisih',
          name: 'penerimaan-selisih',
          component: SelisihRekonsiliasiView,
          meta: { title: 'Selisih Rekonsiliasi', permission: 'discrepancy:create' },
        },
        {
          // FIN-29 Target Pendapatan per unit, bulan, dan jenis (GM PMO)
          // Di bawah /penerimaan/master supaya grup menu Master Pendapatan tetap terbuka.
          path: 'penerimaan/master/target',
          name: 'penerimaan-target',
          component: PenerimaanTargetView,
          meta: { title: 'Target Pendapatan', permission: 'revenuetarget:view' },
        },
        {
          path: 'penerimaan/target',
          redirect: '/penerimaan/master/target',
        },
        {
          path: 'penerimaan/master/target-rab',
          redirect: '/penerimaan/master/target',
        },
        {
          path: 'penerimaan/master/:section?',
          name: 'penerimaan-master',
          component: PenerimaanMasterView,
          meta: { title: 'Master Pendapatan', permission: 'revenue:view' },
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
          path: 'petty-cash',
          name: 'petty-cash',
          component: PettyCashView,
          meta: { title: 'Uang Persediaan', permission: 'procurement:view' },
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
          redirect: '/petty-cash',
        },
        {
          path: 'uang-persediaan',
          redirect: '/petty-cash',
        },
        {
          path: 'gup',
          redirect: '/petty-cash',
        },
        {
          path: 'reports',
          name: 'reports',
          component: ReportsStrategyView,
          meta: { title: 'Laporan Keuangan', permission: 'report:view' },
        },
        {
          // FIN-38 Master Unit Bisnis
          path: 'master/unit-bisnis',
          name: 'master-unit-bisnis',
          component: MasterUnitBisnisView,
          meta: { title: 'Unit Bisnis', permission: 'admin:view' },
        },
        {
          // FIN-39 Master Rekening Bank (bersama Pendapatan dan Pengeluaran)
          path: 'master/rekening-bank',
          name: 'master-rekening-bank',
          component: MasterRekeningBankView,
          meta: { title: 'Rekening Bank', permission: 'admin:view' },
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

  // Staf Unit tidak punya dashboard Pendapatan: langsung ke input Buku Harian.
  if (to.path === '/dashboard' && auth.user.roleCode === 'STAFF_UNIT' && auth.activeWorkspace !== 'PENGELUARAN') {
    return { path: '/revenue', query: { tab: 'buku_harian' } };
  }

  const requiredPerm = to.meta.permission as string | undefined;
  if (requiredPerm && !auth.hasPermission(requiredPerm)) {
    auth.triggerAccessDenied(String(to.meta.title || 'Modul'));
    return { path: '/' };
  }

  return true;
});
