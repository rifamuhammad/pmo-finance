<script setup lang="ts">
import { watch, onMounted, onUnmounted } from 'vue';

const props = defineProps<{
  open: boolean;
  title: string;
  maxWidth?: string;
  preview?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

function onKeydown(e: KeyboardEvent) {
  if (props.open && e.key === 'Escape') {
    if (typeof document !== 'undefined' && document.querySelector('.p-select-overlay, .p-popover')) {
      return;
    }
    emit('close');
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (typeof document !== 'undefined') {
      if (isOpen) {
        document.body.style.overflow = 'hidden';
      } else {
        document.body.style.overflow = '';
      }
    }
  },
  { immediate: true }
);

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.body.style.overflow = '';
  }
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop" :class="{ 'preview-mode': preview }" @click.self="emit('close')">
      <div class="modal-dialog" :style="maxWidth ? { maxWidth } : undefined" role="dialog" aria-modal="true" :aria-label="title">
        <div class="modal-header">
          <h2 class="modal-title">{{ title }}</h2>
          <button
            type="button"
            class="modal-close-btn"
            aria-label="Tutup dialog"
            @click="emit('close')"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
        <div class="modal-body">
          <slot />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 99999;
  background: rgba(14, 33, 55, 0.4);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: clamp(24px, 5vh, 60px) 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  animation: fadeIn 150ms ease-out;
}

.modal-dialog {
  width: 100%;
  max-width: 680px;
  max-height: calc(100dvh - clamp(48px, 10vh, 100px));
  background: var(--bg-surface);
  border-radius: 16px;
  border: 1px solid var(--border-subtle);
  box-shadow: 0 25px 60px -15px rgba(0, 0, 0, 0.35), 0 0 1px 1px rgba(0, 0, 0, 0.05);
  display: flex;
  flex-direction: column;
  margin: auto 0;
  animation: modalSlide 180ms cubic-bezier(0.16, 1, 0.3, 1);
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 20px 24px 16px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.modal-title {
  font-size: 19px;
  font-weight: 620;
  color: var(--text-primary);
  margin: 0;
  letter-spacing: -0.03em;
}

.modal-close-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 140ms ease;
  flex-shrink: 0;
}

.modal-close-btn:hover {
  background: var(--bg-surface);
  color: var(--text-primary);
  border-color: var(--border-strong);
}

.modal-body {
  padding: 20px 24px 24px;
  overflow-y: auto;
  flex: 1;
}

@keyframes fadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes modalSlide {
  from { opacity: 0; transform: translateY(12px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (max-width:600px) {
  .modal-backdrop { padding:12px 8px; }
  .modal-dialog { max-height:calc(100dvh - 24px); }
  .modal-header { padding:10px 12px 10px 16px; }
  .modal-title { font-size:17px; }
  .modal-body { padding:16px; }
  .modal-close-btn { width:44px; height:44px; }
}
.preview-mode { padding: 8px; }
.preview-mode .modal-dialog { min-width: 0; height: calc(100dvh - 16px); max-height: none; }
.preview-mode .modal-header { padding: 8px 14px; }
.preview-mode .modal-title { font-size: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.preview-mode .modal-body { display: flex; flex-direction: column; min-height: 0; padding: 10px; gap: 8px; }
</style>
