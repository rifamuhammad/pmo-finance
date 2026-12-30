import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { setUnauthorizedHandler } from '../services/api';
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
import RekapSumberBayarView from '../modules/RekapSumberBayarView.vue';
import LaporanPeriodikView from '../modules/LaporanPeriodikView.vue';
import SelisihRekonsiliasiView from '../modules/SelisihRekonsiliasiView.vue';
import PenerimaanMasterView from '../modules/PenerimaanMasterView.vue';
import PenerimaanTargetView from '../modules/PenerimaanTargetView.vue';
import ReconciliationView from '../modules/ReconciliationView.vue';
import ReconciliationPenerimaanView from '../modules/ReconciliationPenerimaanView.vue';
import BukuPajakPage from '../modules/laporan/BukuPajakPage.vue';
import FinancialStatementsPage from '../modules/laporan/FinancialStatementsPage.vue';
import BukuBesarPage from '../modules/laporan/BukuBesarPage.vue';
import SiklusAkuntansiPage from '../modules/laporan/SiklusAkuntansiPage.vue';
import DaftarJurnalPage from '../modules/laporan/DaftarJurnalPage.vue';
import RingkasanPengeluaranPage from '../modules/costrequest/RingkasanPengeluaranPage.vue';
import AntreanTugasPage from '../modules/costrequest/AntreanTugasPage.vue';
import HonorariumPage from '../modules/honorarium/HonorariumPage.vue';
import HonorariumMasterPage from '../modules/honorarium/HonorariumMasterPage.vue';
import PengaturanPage from '../modules/pengaturan/PengaturanPage.vue';
import MasterUnitBisnisView from '../modules/MasterUnitBisnisView.vue';
import MasterRekeningBankView from '../modules/MasterRekeningBankView.vue';
import PerjadinPage from '../modules/perjadin/PerjadinPage.vue';
import AdminAuditView from '../modules/AdminAuditView.vue';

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
          meta: { title: 'Pengajuan Biaya', permission: 'costrequest:view' },
        },
        {
          // FIN-26: Purchasing, Cost Control, Manajer Keuangan, dan GM PMO memproses pengajuan yang disetujui unit.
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
        // FIN-54: Buku Pajak di Pengeluaran. Izin dicek di API (report:view, accounting:view, atau procurement:finalize).
        { path: 'pengeluaran/buku-pajak', name: 'pengeluaran-buku-pajak', component: BukuPajakPage, meta: { title: 'Buku Pajak' } },
        // Hak akses KSU berasal dari penugasan yang diperiksa API.
        { path: 'pengeluaran/honorarium', name: 'pengeluaran-honorarium', component: HonorariumPage, meta: { title: 'Honorarium KSU', honorarium: 'view' } },
        // Perjalanan dinas. Izin dicek di API (pengajuan biaya atau procurement).
        // Dua menu: Pengajuan (sampai dicairkan) dan SPJ (sesudahnya). Semua rute memakai komponen yang sama,
        // jadi daftar dan filternya tetap terjaga saat kembali dari detail.
        { path: 'pengeluaran/perjadin', name: 'pengeluaran-perjadin', component: PerjadinPage, meta: { title: 'Pengajuan Perjalanan Dinas' } },
        { path: 'pengeluaran/perjadin/baru', name: 'pengeluaran-perjadin-baru', component: PerjadinPage, meta: { title: 'Pengajuan Perjalanan Dinas' } },
        { path: 'pengeluaran/perjadin/spj', name: 'pengeluaran-perjadin-spj', component: PerjadinPage, meta: { title: 'SPJ Perjalanan Dinas' } },
        { path: 'pengeluaran/perjadin/spj/:id', name: 'pengeluaran-perjadin-spj-detail', component: PerjadinPage, meta: { title: 'Detail SPJ Perjalanan Dinas' } },
        { path: 'pengeluaran/perjadin/:id', name: 'pengeluaran-perjadin-detail', component: PerjadinPage, meta: { title: 'Detail Perjalanan Dinas' } },
        { path: 'pengeluaran/perjadin/:id/ubah', name: 'pengeluaran-perjadin-ubah', component: PerjadinPage, meta: { title: 'Ubah Perjalanan Dinas' } },
        // FIN-58: modul Akuntansi dibuka lagi. Jurnal otomatis, buku besar, tutup buku, dan laporan keuangan.
        {
          path: 'laporan/ringkasan',
          name: 'laporan-ringkasan',
          component: () => import('../modules/laporan/OverviewPage.vue'),
          meta: { title: 'Ringkasan Akuntansi', permission: ['accounting:view', 'accounting:bank:view', 'report:view'] },
        },
        { path: 'laporan/keuangan', name: 'laporan-keuangan', component: FinancialStatementsPage, meta: { title: 'Laporan Keuangan', permission: 'report:view' } },
        { path: 'laporan/buku-pajak', name: 'laporan-buku-pajak', component: BukuPajakPage, meta: { title: 'Buku Pajak' } },
        { path: 'laporan/jurnal', name: 'laporan-jurnal', component: DaftarJurnalPage, meta: { title: 'Daftar Jurnal', permission: 'accounting:view' } },
        { path: 'laporan/siklus-akuntansi', name: 'laporan-siklus-akuntansi', component: SiklusAkuntansiPage, meta: { title: 'Tutup Buku', permission: 'accounting:view' } },
        { path: 'laporan/buku-besar', name: 'laporan-buku-besar', component: BukuBesarPage, meta: { title: 'Buku Besar', permission: 'accounting:view' } },
        {
          path: 'laporan/bku',
          name: 'laporan-bku',
          component: () => import('../modules/laporan/BukuKasUmumPage.vue'),
          meta: { title: 'Buku Kas Umum', permission: ['accounting:view', 'accounting:bank:view'] },
        },
        {
          path: 'laporan/buku-bank',
          name: 'laporan-buku-bank',
          component: () => import('../modules/laporan/BukuBankPage.vue'),
          meta: { title: 'Buku Bank', permission: ['accounting:view', 'accounting:bank:view'] },
        },
        {
          path: 'laporan/lpj',
          name: 'laporan-lpj',
          component: () => import('../modules/laporan/PaketLpjPage.vue'),
          meta: { title: 'Paket LPJ Bulanan', permission: ['accounting:view', 'accounting:bank:view', 'report:view'] },
        },
        // Aset Tetap dan Penggajian masih Coming Soon.
        { path: 'laporan/:rest(.*)*', redirect: '/' },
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
          // Bendahara mengimpor DRAUK dan membagi dana block grant ke unit. Manajer Unit mengecek dana yang masuk.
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
          // Pendapatan: upload dan daftar mutasi rekening koran murni (tanpa status cocok, dokumen, dan aksi)
          path: 'penerimaan/mutasi-bank',
          name: 'penerimaan-mutasi-bank',
          component: ReconciliationPenerimaanView,
          meta: { title: 'Mutasi Bank', permission: 'reconciliation:view', reconMode: 'mutasi' },
        },
        {
          // Pendapatan: verifikasi tiga sumber Buku Harian (sebelumnya Rekonsiliasi Pendapatan)
          path: 'penerimaan/verifikasi',
          name: 'penerimaan-verifikasi',
          component: () => import('../modules/RekonsiliasiPenerimaanView.vue'),
          meta: { title: 'Verifikasi Pendapatan', permission: 'revenue:reconcile' },
        },
        {
          // Pendapatan: rekonsiliasi mutasi rekening koran terhadap Buku Harian (detail pencocokan & penandaan)
          path: 'penerimaan/rekonsiliasi',
          name: 'penerimaan-rekonsiliasi',
          component: ReconciliationPenerimaanView,
          meta: { title: 'Rekonsiliasi Pendapatan', permission: 'reconciliation:view', reconMode: 'rekonsiliasi' },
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
        // Master untuk honorarium. Ditaruh sebelum rute master umum supaya tidak tertangkap :section.
        { path: 'pengeluaran/master/karyawan', name: 'pengeluaran-master-karyawan', component: HonorariumMasterPage, meta: { title: 'Karyawan PMO', honorarium: 'employees' } },
        // Pengaturan Pengeluaran (angka acuan per bagian). Hanya Manajer Keuangan yang mengubah, dicek di API.
        { path: 'pengeluaran/pengaturan', redirect: '/pengeluaran/pengaturan/honorarium' },
        { path: 'pengeluaran/pengaturan/:section(honorarium|perjadin)', name: 'pengeluaran-pengaturan', component: PengaturanPage, meta: { title: 'Pengaturan', permission: 'procurement:approve' } },
        // Unit Bisnis dan Rekening Bank pindah ke master bersama (FIN-38, FIN-39), supaya tidak dobel.
        { path: 'pengeluaran/master/unit', redirect: '/master/unit-bisnis' },
        { path: 'pengeluaran/master/bank', redirect: '/master/rekening-bank' },
        {
          // Izin dicek per bagian di dalam halaman (vendor, akun beban).
          path: 'pengeluaran/master/:section?',
          name: 'pengeluaran-master',
          component: PengeluaranMasterView,
          meta: { title: 'Master Pengeluaran' },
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
        { path: 'accounting', redirect: '/' },
        {
          // Uang Persediaan (GUP/TUP) dikelola di luar aplikasi sejak Iterasi 1. Link lama diarahkan ke Tagihan Langsung.
          path: 'petty-cash',
          redirect: '/procurement',
        },
        // Aset Tetap dan Penggajian dikunci (Coming Soon di halaman Pilih Modul).
        { path: 'assets', redirect: '/' },
        {
          path: 'inventaris',
          redirect: '/assets',
        },
        {
          path: 'fixed-assets',
          redirect: '/assets',
        },
        { path: 'hris', redirect: '/' },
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
        { path: 'reports', redirect: '/' },
        {
          // FIN-38 Master Unit Bisnis
          path: 'master/unit-bisnis',
          name: 'master-unit-bisnis',
          component: MasterUnitBisnisView,
          // Satu master untuk semua workspace. Pemegang allocation:view melihat daftar unit aktif saja.
          meta: { title: 'Unit Bisnis', permission: ['admin:view', 'allocation:view'] },
        },
        {
          // FIN-39 Master Rekening Bank (bersama Pendapatan dan Pengeluaran)
          path: 'master/rekening-bank',
          name: 'master-rekening-bank',
          component: MasterRekeningBankView,
          // Satu master untuk semua workspace. Selain pengelola master hanya melihat rekening aktif.
          meta: { title: 'Rekening Bank', permission: ['admin:view', 'reconciliation:view', 'revenue:view'] },
        },
        {
          path: 'admin',
          name: 'admin',
          component: AdminAuditView,
          meta: { title: 'Manajemen Akses', roles: ['SUPER_ADMIN'] },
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

  if (!auth.user?.honorariumAccess) {
    await auth.fetchMe();
    if (!auth.user) {
      return { path: '/login' };
    }
  }

  const requiredRoles = to.meta.roles as string[] | undefined;
  const roleOk = !requiredRoles || auth.hasAnyRole(...requiredRoles);
  const requiredPerm = to.meta.permission as string | string[] | undefined;
  const permOk = !requiredPerm || (Array.isArray(requiredPerm) ? requiredPerm.some((p) => auth.hasPermission(p)) : auth.hasPermission(requiredPerm));
  const honorAccess = to.name === 'pengeluaran-pengaturan' && to.params.section === 'honorarium'
    ? 'manage'
    : to.meta.honorarium as keyof typeof auth.honorariumAccess | undefined;
  if (!roleOk || !permOk || (honorAccess && !auth.honorariumAccess[honorAccess])) {
    auth.triggerAccessDenied(String(to.meta.title || 'Modul'));
    return { path: '/' };
  }

  return true;
});

// Sesi ditolak server (token kedaluwarsa atau sudah logout): kembali ke login.
setUnauthorizedHandler(() => {
  const auth = useAuthStore();
  if (!auth.token) return;
  auth.logoutLocal();
  if (router.currentRoute.value.path !== '/login') {
    router.replace({ path: '/login', query: { sesi: 'berakhir' } });
  }
});
