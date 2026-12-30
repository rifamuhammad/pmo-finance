<script setup lang="ts">
import { ref, computed, watch, onUnmounted, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth';

const props = defineProps<{
  isOpen: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const router = useRouter();
const auth = useAuthStore();
const searchQuery = ref('');
const searchInput = ref<HTMLInputElement | null>(null);

interface AppTile {
  id: string;
  title: string;
  route?: string;
  action?: 'ai';
  icon: string;
  permission?: string;
  badge?: string;
  badgeColor?: string;
}

const appTiles = computed<AppTile[]>(() => [
  {
    id: 'dashboard',
    title: 'Executive Dashboard',
    route: '/dashboard',
    icon: 'dashboard',
  },
  {
    id: 'approvals',
    title: 'Approval Inbox',
    route: '/approvals',
    permission: 'approval:view',
    icon: 'approvals',
    badge: auth.pendingApprovalsCount > 0 ? `${auth.pendingApprovalsCount} Menunggu` : undefined,
    badgeColor: '#ef4444',
  },
  {
    id: 'budgets',
    title: 'Perencanaan Anggaran',
    route: '/budgets',
    permission: 'budget:view',
    icon: 'budgets',
  },
  {
    id: 'procurement',
    title: 'Pengadaan Lab & PO',
    route: '/procurement',
    permission: 'procurement:view',
    icon: 'procurement',
  },
  {
    id: 'expenses',
    title: 'Expenses & Klaim Biaya',
    route: '/procurement?tab=expenses',
    permission: 'expense:view',
    icon: 'expenses',
  },
  {
    id: 'revenue',
    title: 'Penerimaan',
    route: '/revenue',
    permission: 'revenue:view',
    icon: 'revenue',
  },
  {
    id: 'reconciliation',
    title: 'Kas & Rekonsiliasi Bank',
    route: '/reconciliation',
    permission: 'reconciliation:view',
    icon: 'reconciliation',
  },
  ...(auth.honorariumAccess.view ? [{
    id: 'honorarium', title: 'Honorarium KSU', route: '/pengeluaran/honorarium', icon: 'hris',
  }] : []),
  ...(auth.honorariumAccess.employees ? [{
    id: 'karyawan', title: 'Karyawan PMO', route: '/pengeluaran/master/karyawan', icon: 'hris',
  }] : []),
  {
    id: 'admin',
    title: 'Manajemen Akses',
    route: '/admin',
    permission: 'admin:manage',
    icon: 'admin',
  },
]);

function isTileLocked(tile: AppTile): boolean {
  if (tile.id === 'admin') return !auth.hasAnyRole('SUPER_ADMIN');
  if (!tile.permission) return false;
  return !auth.hasPermission(tile.permission);
}

const filteredTiles = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  const visible = appTiles.value.filter((tile) => tile.id !== 'admin' || auth.hasAnyRole('SUPER_ADMIN'));
  if (!query) return visible;
  return visible.filter((tile) => tile.title.toLowerCase().includes(query));
});

function handleTileClick(tile: AppTile) {
  if (isTileLocked(tile)) {
    auth.triggerAccessDenied(tile.title);
    return;
  }
  emit('close');
  if (tile.route) {
    router.push(tile.route);
  }
}

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.isOpen) {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

watch(
  () => props.isOpen,
  (val) => {
    if (val) {
      searchQuery.value = '';
      window.addEventListener('keydown', onGlobalKeydown, true);
      nextTick(() => {
        searchInput.value?.focus();
      });
    } else {
      window.removeEventListener('keydown', onGlobalKeydown, true);
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown, true);
});
</script>

<template>
  <Transition name="launchpad-fade">
    <div
      v-if="isOpen"
      class="launchpad-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Menu aplikasi PMO"
      @click="emit('close')"
    >
      <div class="launchpad-container" @click.stop>
        <!-- Launchpad Top Bar with Search -->
        <div class="launchpad-search-wrap">
          <div class="launchpad-search-bar">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="launchpad-search-icon"
            >
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input
              ref="searchInput"
              v-model="searchQuery"
              type="text"
              class="launchpad-search-input" aria-label="Cari aplikasi"
              placeholder="Cari modul atau fitur ERP..."
              autocomplete="off"
              spellcheck="false"
              @keydown.esc.stop="emit('close')"
            />
            <button
              v-if="searchQuery"
              type="button"
              class="search-clear-btn"
              title="Bersihkan Pencarian"
              @click.stop="searchQuery = ''; searchInput?.focus()"
            >
              ✕
            </button>
            <button type="button" class="launchpad-esc-hint" title="Tutup (Esc)" @click.stop="emit('close')">Tutup</button>
          </div>
        </div>

        <div class="launchpad-grid">
          <button type="button"
            v-for="tile in filteredTiles"
            :key="tile.id"
            class="launchpad-app-card"
            :class="{ 'is-locked': isTileLocked(tile) }"
            @click.stop="handleTileClick(tile)"
          >
            <div class="app-icon-squircle">
              <span v-if="tile.badge && !isTileLocked(tile)" class="app-badge" :style="{ background: tile.badgeColor || '#034693' }">
                {{ tile.badge }}
              </span>

              <!-- Lock Badge when Unauthorized -->
              <span v-if="isTileLocked(tile)" class="app-lock-badge" title="Akses Dibatasi">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" fill="none" stroke="currentColor" stroke-width="2.5"></path>
                </svg>
              </span>

              <!-- Dashboard Icon -->
              <svg v-if="tile.icon === 'dashboard'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="7" height="9" rx="1.5"></rect>
                <rect x="14" y="3" width="7" height="5" rx="1.5"></rect>
                <rect x="14" y="12" width="7" height="9" rx="1.5"></rect>
                <rect x="3" y="16" width="7" height="5" rx="1.5"></rect>
              </svg>

              <!-- Approvals Icon -->
              <svg v-else-if="tile.icon === 'approvals'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M9 11l3 3L22 4"></path>
                <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>
              </svg>

              <!-- Budgets Icon -->
              <svg v-else-if="tile.icon === 'budgets'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="1" x2="12" y2="23"></line>
                <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>
              </svg>

              <!-- Procurement Icon -->
              <svg v-else-if="tile.icon === 'procurement'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-2z"></path>
                <line x1="3" y1="6" x2="21" y2="6"></line>
                <path d="M16 10a4 4 0 0 1-8 0"></path>
              </svg>

              <!-- Expenses Icon -->
              <svg v-else-if="tile.icon === 'expenses'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="5" width="20" height="14" rx="2"></rect>
                <line x1="2" y1="10" x2="22" y2="10"></line>
              </svg>

              <!-- Revenue Icon -->
              <svg v-else-if="tile.icon === 'revenue'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="4" width="20" height="16" rx="2"></rect>
                <line x1="12" y1="8" x2="12" y2="16"></line>
                <line x1="8" y1="12" x2="16" y2="12"></line>
              </svg>

              <!-- Reconciliation Icon -->
              <svg v-else-if="tile.icon === 'reconciliation'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="1" y="4" width="22" height="16" rx="2" ry="2"></rect>
                <line x1="1" y1="10" x2="23" y2="10"></line>
              </svg>

              <!-- Accounting Icon -->
              <svg v-else-if="tile.icon === 'accounting'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path>
                <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path>
              </svg>

              <!-- Petty Cash Icon -->

              <!-- Assets Icon -->
              <svg v-else-if="tile.icon === 'assets'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="7" width="20" height="14" rx="2" ry="2"></rect>
                <path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"></path>
              </svg>

              <!-- HRIS Icon -->
              <svg v-else-if="tile.icon === 'hris'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="9" cy="7" r="4"></circle>
                <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
                <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
              </svg>

              <!-- Reports Icon -->
              <svg v-else-if="tile.icon === 'reports'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="20" x2="18" y2="10"></line>
                <line x1="12" y1="20" x2="12" y2="4"></line>
                <line x1="6" y1="20" x2="6" y2="14"></line>
              </svg>

              <!-- Admin Icon -->
              <svg v-else-if="tile.icon === 'admin'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="3"></circle>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
              </svg>

              <!-- AI Icon -->
              <svg v-else-if="tile.icon === 'ai'" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"></path>
              </svg>
            </div>

            <div class="app-text-block">
              <span class="app-title">{{ tile.title }}</span>
              <span v-if="isTileLocked(tile)" class="app-lock-sub">Akses dibatasi</span>
            </div>
          </button>
        </div>

        <div v-if="filteredTiles.length === 0" class="launchpad-empty">
          <p>Tidak ada modul atau fitur yang cocok dengan "{{ searchQuery }}"</p>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.launchpad-overlay { position:fixed; inset:0; z-index:9999; background:#0e213766; backdrop-filter:blur(4px); overflow:auto; padding:clamp(16px,8vh,68px) 14px }
.launchpad-container { color:#15375a; max-width:720px; margin:auto; background:white; box-shadow:0 25px 65px #112d4833; border-radius:18px }
.launchpad-search-bar { display:flex; align-items:center; gap:12px; border-bottom:1px solid #dce3ea; padding:16px 20px }
.launchpad-search-input { flex:1; min-width:0; border:0; outline:none; font:inherit; font-size:16px; color:inherit }
.launchpad-search-bar:focus-within { border-color:#20568b }
.launchpad-search-bar button { background:#f0f4f8; border:none; border-radius:7px; font-size:13px; padding:8px 10px; color:inherit; cursor:pointer }
.launchpad-grid { display:grid; grid-template-columns:repeat(3,1fr); padding:16px; gap:6px }
.launchpad-app-card { display:flex; align-items:center; gap:12px; text-align:left; padding:15px 12px; border:0; background:none; color:inherit; cursor:pointer; border-radius:10px; font-size:13px; font-weight:550; transition:background .18s }
.launchpad-app-card:hover { background:#f4f7fb }
.app-icon-squircle { position:relative; display:grid; place-items:center; border-radius:10px; background:#ebf2f9; color:#265885; width:42px; height:42px; flex-shrink:0 }
.app-icon-squircle > svg { width:22px; height:22px }
.app-badge,.app-lock-badge { position:absolute; top:-6px; right:-6px; font-size:10px; background:white; padding:2px 4px; border-radius:6px; color:white }
.app-lock-badge { color:#69788c }
.app-lock-sub { display:block; font-size:11px; margin-top:3px; font-weight:400 }
.launchpad-app-card.is-locked { color:#677688 }
.launchpad-app-card.is-locked .app-icon-squircle { background:#f1f3f5; color:inherit }
.launchpad-empty { padding:0 20px 28px; overflow-wrap:anywhere }
.launchpad-fade-enter-active,.launchpad-fade-leave-active { transition:opacity .16s }
.launchpad-fade-enter-from,.launchpad-fade-leave-to { opacity:0 }
@media(max-width:660px) {
  .launchpad-grid { grid-template-columns:repeat(2,1fr); padding:8px }
  .launchpad-app-card { flex-direction:column; text-align:center }
  .launchpad-search-bar { padding:14px 12px; gap:6px }
}
</style>
