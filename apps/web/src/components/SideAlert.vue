<script setup lang="ts">
/**
 * Alert yang masuk dari kanan atas, misalnya daftar isian yang perlu diperbaiki sebelum Simpan.
 * Hilang sendiri setelah beberapa detik, atau ditutup manual.
 */
import { onBeforeUnmount, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    items?: string[];
    variant?: 'danger' | 'warning' | 'success';
    duration?: number;
  }>(),
  { items: () => [], variant: 'danger', duration: 6000 }
);
const emit = defineEmits<{ (e: 'close'): void }>();

let timer: ReturnType<typeof setTimeout> | null = null;
function clear() {
  if (timer) clearTimeout(timer);
  timer = null;
}
watch(
  () => [props.open, props.items.join('|')],
  () => {
    clear();
    if (props.open && props.duration > 0) timer = setTimeout(() => emit('close'), props.duration);
  },
  { immediate: true }
);
onBeforeUnmount(clear);
</script>

<template>
  <Teleport to="body">
    <Transition name="side-alert">
      <div v-if="open" class="side-alert" :data-v="variant" role="alert" aria-live="assertive" @mouseenter="clear">
        <div class="sa-icon" aria-hidden="true">
          <svg v-if="variant === 'success'" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" /></svg>
          <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
        </div>
        <div class="sa-body">
          <strong>{{ title }}</strong>
          <ul v-if="items.length">
            <li v-for="(it, i) in items" :key="i">{{ it }}</li>
          </ul>
        </div>
        <button type="button" class="sa-close" aria-label="Tutup" @click="emit('close')">×</button>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.side-alert {
  --sa-accent: #dc2626;
  --sa-soft: #fef2f2;
  position: fixed;
  top: 84px;
  right: 20px;
  z-index: 100000;
  display: flex;
  gap: 12px;
  width: min(380px, calc(100vw - 40px));
  padding: 14px 14px 14px 16px;
  border-radius: 12px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-left: 4px solid var(--sa-accent);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.06);
}
.side-alert[data-v='warning'] { --sa-accent: #d97706; --sa-soft: #fffbeb; }
.side-alert[data-v='success'] { --sa-accent: #059669; --sa-soft: #ecfdf5; }
.sa-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 999px; background: var(--sa-soft); color: var(--sa-accent); }
.sa-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; padding-top: 5px; }
.sa-body strong { font-size: 0.86rem; font-weight: 600; color: #111827; }
.sa-body ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 3px; }
.sa-body li { font-size: 0.8rem; color: #374151; line-height: 1.45; }
.sa-close { flex: none; align-self: flex-start; width: 26px; height: 26px; border: none; border-radius: 6px; background: transparent; color: #9ca3af; font-size: 18px; line-height: 1; cursor: pointer; }
.sa-close:hover { background: #f3f4f6; color: #374151; }
.side-alert-enter-active, .side-alert-leave-active { transition: transform 0.28s cubic-bezier(0.2, 0.8, 0.2, 1), opacity 0.28s ease; }
.side-alert-enter-from, .side-alert-leave-to { transform: translateX(calc(100% + 24px)); opacity: 0; }
@media (prefers-reduced-motion: reduce) {
  .side-alert-enter-active, .side-alert-leave-active { transition: opacity 0.15s ease; }
  .side-alert-enter-from, .side-alert-leave-to { transform: none; }
}
</style>
