<script setup lang="ts">
/**
 * Dropdown kategori pelanggan/pembayar baru (Perorangan atau Bisnis + jenisnya). Satu tema dengan
 * dropdown PrimeVue lain (Rincian layanan, Master Pelanggan): kelas tampilan diberikan oleh induk.
 */
import Select from 'primevue/select';
import { CUSTOMER_KIND_GROUPS, type CustomerKind } from '../utils/customerKind';

defineProps<{ modelValue: CustomerKind | ''; placeholder?: string; disabled?: boolean }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: CustomerKind | ''): void; (e: 'change', v: CustomerKind | ''): void }>();

function onUpdate(v: CustomerKind | null) {
  emit('update:modelValue', v || '');
  emit('change', v || '');
}
</script>

<template>
  <Select
    :model-value="modelValue || null"
    :options="CUSTOMER_KIND_GROUPS"
    option-label="label"
    option-value="value"
    option-group-label="label"
    option-group-children="options"
    :placeholder="placeholder || 'Pilih kategori'"
    :disabled="disabled"
    aria-label="Kategori"
    @update:model-value="onUpdate"
  >
    <template #optiongroup="{ option }">
      <span class="ck-group">{{ option.label }}</span>
    </template>
    <template #option="{ option }">
      <span class="ck-opt">
        <span class="ck-name">{{ option.short }}</span>
        <small class="ck-hint">{{ option.hint }}</small>
      </span>
    </template>
  </Select>
</template>

<style scoped>
.ck-group { font-size: 0.7rem; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #64748b; }
.ck-opt { display: flex; flex-direction: column; gap: 1px; line-height: 1.25; }
.ck-name { font-size: 0.88rem; color: var(--text-primary, #0f172a); }
.ck-hint { font-size: 0.74rem; color: #64748b; }
</style>
