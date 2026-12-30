import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { apiFetch } from '../services/api';
import { unitName } from '../utils/unitName';

export interface UserProfile {
  id: string;
  email: string;
  fullName: string;
  roleCode: string;
  roleName: string;
  permissions: string[];
  approvalLimit: number;
  businessUnitId: string | null;
  businessUnitName: string;
  businessUnitCode: string;
  honorariumAccess?: { view: boolean; employees: boolean; manage: boolean };
  isDemoData: boolean;
}

export type FinanceWorkspace = 'GATEWAY' | 'PENERIMAAN' | 'PENGELUARAN' | 'LAPORAN';

/** Nama peran Iterasi 1 yang dipakai di tampilan (sesuai use case diagram). */
const ROLE_DISPLAY_NAME: Record<string, string> = {
  GM_PMO: 'GM PMO',
  FINANCE_MANAGER: 'Manajer Keuangan',
  BENDAHARA: 'Bendahara',
  UNIT_MANAGER: 'Manajer Unit',
  STAFF_UNIT: 'Staf Unit',
  PROCUREMENT: 'Staf Pengadaan',
};
const UNIT_ROLE_CODES = ['UNIT_MANAGER', 'STAFF_UNIT'];

/** "BU-TCI" menjadi "PMO TCI". Kalau kode tidak ada, pakai nama unit. */
function shortUnitName(code?: string | null, name?: string | null): string {
  if (code && code !== 'ALL') return unitName({ code, name });
  return name || '';
}

/**
 * Nama peran untuk tampilan. Peran unit ditulis bersama unitnya, misalnya "Manajer Unit PMO TCI" atau
 * "Staf Unit PMO TCI", karena hak aksesnya terbatas ke unit itu.
 */
export function formatRoleLabel(params: {
  roleCode?: string | null;
  roleName?: string | null;
  businessUnitCode?: string | null;
  businessUnitName?: string | null;
}): string {
  const code = params.roleCode || '';
  const base = ROLE_DISPLAY_NAME[code] || params.roleName || code || 'Pengguna';
  if (!UNIT_ROLE_CODES.includes(code)) return base;
  if (['KSU', 'BU-PUSAT'].includes(params.businessUnitCode || '')) {
    return code === 'STAFF_UNIT' ? 'Staf Sekretariat KSU' : 'Manajer KSU';
  }
  const unit = shortUnitName(params.businessUnitCode, params.businessUnitName);
  return unit ? `${base} ${unit}` : base;
}

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(localStorage.getItem('pmo_erp_token'));
  const user = ref<UserProfile | null>(
    localStorage.getItem('pmo_erp_user') ? JSON.parse(localStorage.getItem('pmo_erp_user')!) : null
  );
  const activePeriod = ref<{ id: string; code: string; name: string; status?: string; isClosed: boolean } | null>(null);
  const unreadNotifications = ref<number>(0);
  const pendingApprovalsCount = ref<number>(0);
  // FIN-55: jumlah tugas alur Pengeluaran baru (lencana Antrean Persetujuan).
  const pengeluaranTaskCount = ref<number>(0);
  const settings = ref<Record<string, string>>({});
  // Dev: pembuat boleh memproses dokumennya sendiri (ALLOW_SELF_APPROVAL di server).
  const allowSelfApproval = ref(false);
  const selectedBusinessUnitId = ref<string>('');
  const theme = ref<'light'>('light');
  const accessDeniedAlert = ref<{ show: boolean; moduleName: string; roleName: string } | null>(null);

  const storedWorkspace = localStorage.getItem('pmo_active_workspace');
  const activeWorkspace = ref<FinanceWorkspace>(
    storedWorkspace === 'PENERIMAAN' || storedWorkspace === 'PENGELUARAN' || storedWorkspace === 'LAPORAN' ? storedWorkspace : 'GATEWAY'
  );

  // Clear any legacy simulation state from storage
  localStorage.removeItem('pmo_simulated_role');

  const effectiveRoleCode = computed(() => {
    return user.value?.roleCode || '';
  });

  const effectiveRoleName = computed(() => formatRoleLabel(user.value ?? {}));

  const effectivePermissions = computed<string[]>(() => {
    return user.value?.permissions || [];
  });

  const isAuthenticated = computed(() => Boolean(token.value && user.value));

  function triggerAccessDenied(moduleName: string) {
    accessDeniedAlert.value = {
      show: true,
      moduleName,
      roleName: effectiveRoleName.value,
    };
    // Auto dismiss after 4 seconds
    setTimeout(() => {
      if (accessDeniedAlert.value?.moduleName === moduleName) {
        accessDeniedAlert.value = null;
      }
    }, 4000);
  }

  function dismissAccessDenied() {
    accessDeniedAlert.value = null;
  }

  function applyTheme(_newTheme?: 'light' | 'dark') {
    theme.value = 'light';
    localStorage.setItem('pmo_erp_theme', 'light');
    document.documentElement.setAttribute('data-theme', 'light');
    document.documentElement.classList.remove('dark');
  }

  function toggleTheme() {
    applyTheme();
  }

  function hasPermission(perm: string): boolean {
    if (!user.value) return false;
    const perms = effectivePermissions.value;
    const currentRole = effectiveRoleCode.value;
    if (currentRole === 'AUDITOR' && !perm.endsWith(':view')) return false;
    return perms.includes(perm) || perms.includes('*');
  }

  function hasAnyRole(...roles: string[]): boolean {
    if (!user.value) return false;
    return roles.includes(effectiveRoleCode.value);
  }

  const canAccessPenerimaan = computed<boolean>(() => {
    if (!user.value) return false;
    return (
      hasPermission('revenue:view') ||
      hasPermission('cashier:view') ||
      hasPermission('payment:view') ||
      hasPermission('reconciliation:view')
    );
  });

  const honorariumAccess = computed(() => user.value?.honorariumAccess ?? {
    view: false, employees: false, manage: false,
  });

  const canAccessPengeluaran = computed<boolean>(() => {
    if (!user.value) return false;
    return (
      hasPermission('blockgrant:view') ||
      // Staf Unit (FIN-37) hanya memegang izin pengajuan cost, tapi tetap perlu masuk Pengeluaran untuk mengajukan.
      hasPermission('costrequest:view') ||
      hasPermission('budget:view') ||
      hasPermission('procurement:view') ||
      hasPermission('expense:view') ||
      hasPermission('accounting:view') ||
      hasPermission('admin:view')
    );
  });

  const canViewConsolidatedBooks = computed(() => {
    if (!user.value) return false;
    if (user.value.businessUnitId && UNIT_ROLE_CODES.includes(user.value.roleCode)) return false;
    return ['accounting:view', 'accounting:bank:view', 'report:view'].some(p => hasPermission(p));
  });
  const accountingHome = computed(() => {
    if (canViewConsolidatedBooks.value) return '/laporan/ringkasan';
    if (hasPermission('report:view')) return '/laporan/keuangan';
    if (hasPermission('accounting:view')) return '/laporan/jurnal';
    return '/laporan/buku-pajak';
  });
  const canAccessLaporan = computed(() => canViewConsolidatedBooks.value ||
    hasPermission('report:view') || hasPermission('accounting:view') || hasPermission('procurement:finalize'));

  function setWorkspace(ws: FinanceWorkspace): boolean {
    if (ws === 'LAPORAN' && !canAccessLaporan.value) {
      triggerAccessDenied('Modul Akuntansi');
      return false;
    }
    if (ws === 'PENERIMAAN' && !canAccessPenerimaan.value) {
      triggerAccessDenied('Ruang Kerja Penerimaan');
      return false;
    }
    if (ws === 'PENGELUARAN' && !canAccessPengeluaran.value) {
      triggerAccessDenied('Ruang Kerja Pengeluaran');
      return false;
    }
    activeWorkspace.value = ws;
    if (ws === 'GATEWAY') {
      localStorage.removeItem('pmo_active_workspace');
    } else {
      localStorage.setItem('pmo_active_workspace', ws);
    }
    return true;
  }

  function resetWorkspace() {
    activeWorkspace.value = 'GATEWAY';
    localStorage.removeItem('pmo_active_workspace');
  }

  function ensureValidWorkspace() {
    if (!user.value) return;
    if (activeWorkspace.value === 'PENERIMAAN' && canAccessPenerimaan.value) return;
    if (activeWorkspace.value === 'PENGELUARAN' && canAccessPengeluaran.value) return;
    if (activeWorkspace.value === 'LAPORAN' && canAccessLaporan.value) return;
    if (canAccessPenerimaan.value) {
      setWorkspace('PENERIMAAN');
    } else if (canAccessPengeluaran.value) {
      setWorkspace('PENGELUARAN');
    }
  }

  async function login(email: string, password: string) {
    const res = await apiFetch<{ token: string; user: UserProfile }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    token.value = res.data.token;
    user.value = res.data.user;
    localStorage.setItem('pmo_erp_token', res.data.token);
    localStorage.setItem('pmo_erp_user', JSON.stringify(res.data.user));
    resetWorkspace();
    if (res.data.user.businessUnitId) {
      selectedBusinessUnitId.value = res.data.user.businessUnitId;
    } else {
      selectedBusinessUnitId.value = '';
    }
    await fetchMe();
  }

  async function fetchMe() {
    if (!token.value) return;
    try {
      const res = await apiFetch<{
        user: UserProfile;
        activePeriod: { id: string; code: string; name: string; status?: string; isClosed: boolean } | null;
        unreadNotifications: number;
        pendingApprovalsCount?: number;
        pengeluaranTaskCount?: number;
        allowSelfApproval?: boolean;
        settings: Record<string, string>;
      }>('/auth/me');
      user.value = res.data.user;
      activePeriod.value = res.data.activePeriod;
      unreadNotifications.value = res.data.unreadNotifications ?? 0;
      pendingApprovalsCount.value = res.data.pendingApprovalsCount ?? 0;
      pengeluaranTaskCount.value = res.data.pengeluaranTaskCount ?? 0;
      settings.value = res.data.settings || {};
      allowSelfApproval.value = Boolean(res.data.allowSelfApproval);
      localStorage.setItem('pmo_erp_user', JSON.stringify(res.data.user));
    } catch {
      logoutLocal();
    }
  }

  async function refreshCounters() {
    await fetchMe();
  }

  function logoutLocal() {
    token.value = null;
    user.value = null;
    activeWorkspace.value = 'GATEWAY';
    localStorage.removeItem('pmo_erp_token');
    localStorage.removeItem('pmo_erp_user');
    localStorage.removeItem('pmo_active_workspace');
  }

  async function logout() {
    try {
      if (token.value) {
        await apiFetch('/auth/logout', { method: 'POST' });
      }
    } catch {
      // Token yang sudah kedaluwarsa ditolak server. Sesi lokal tetap dihapus.
    } finally {
      logoutLocal();
    }
  }

  return {
    token,
    user,
    activePeriod,
    unreadNotifications,
    pendingApprovalsCount,
    pengeluaranTaskCount,
    settings,
    selectedBusinessUnitId,
    theme,
    activeWorkspace,
    canAccessPenerimaan,
    canAccessPengeluaran,
    honorariumAccess,
    canAccessLaporan,
    canViewConsolidatedBooks,
    accountingHome,
    setWorkspace,
    resetWorkspace,
    ensureValidWorkspace,
    effectiveRoleCode,
    effectiveRoleName,
    effectivePermissions,
    accessDeniedAlert,
    triggerAccessDenied,
    dismissAccessDenied,
    isAuthenticated,
    allowSelfApproval,
    applyTheme,
    toggleTheme,
    hasPermission,
    hasAnyRole,
    login,
    fetchMe,
    refreshCounters,
    logout,
    logoutLocal,
  };
});
