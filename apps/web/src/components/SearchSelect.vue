<script setup lang="ts">
/**
 * Pilihan dengan pencarian. Klik atau tekan panah bawah untuk membuka, ketik untuk menyaring, Enter untuk memilih.
 * Tampilannya sama dengan .form-input. allowCustom: boleh mengetik nilai di luar daftar (misalnya kota tujuan).
 * Daftar dipasang di body (Teleport) supaya tidak terpotong popup, drawer, atau tabel yang bisa digulir.
 */
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue';

export interface SearchOption {
  value: string;
  label: string;
  sub?: string;
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: SearchOption[];
    id?: string;
    placeholder?: string;
    invalid?: boolean;
    disabled?: boolean;
    allowCustom?: boolean;
    emptyText?: string;
    ariaLabel?: string;
    maxlength?: number;
  }>(),
  { placeholder: 'Pilih', emptyText: 'Tidak ada yang cocok', maxlength: 120, id: undefined, ariaLabel: undefined }
);
const emit = defineEmits<{ 'update:modelValue': [value: string]; blur: [] }>();

const MAX_TAMPIL = 200;
const uid = `ss-${Math.random().toString(36).slice(2, 9)}`;
const listId = `${uid}-list`;
const inputEl = ref<HTMLInputElement | null>(null);
const wrapEl = ref<HTMLElement | null>(null);
const listEl = ref<HTMLElement | null>(null);
const open = ref(false);
const typing = ref(false);
const query = ref('');
const active = ref(-1);
const pos = ref({ top: 0, left: 0, width: 0, maxHeight: 280, above: false, z: 99999 });

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const selected = computed(() => props.options.find((o) => o.value === props.modelValue) ?? null);
const shownText = computed(() => (typing.value ? query.value : (selected.value?.label ?? (props.allowCustom ? props.modelValue : ''))));

interface Row extends SearchOption {
  custom?: boolean;
}
const rows = computed<Row[]>(() => {
  const q = typing.value ? norm(query.value) : '';
  const words = q.split(' ').filter(Boolean);
  const hit = words.length ? props.options.filter((o) => words.every((w) => norm(`${o.label} ${o.sub ?? ''}`).includes(w))) : props.options;
  const out: Row[] = hit.slice(0, MAX_TAMPIL);
  if (props.allowCustom && q && !props.options.some((o) => norm(o.label) === q)) {
    out.unshift({ value: query.value.trim(), label: `Pakai "${query.value.trim()}"`, custom: true });
  }
  return out;
});
const terpotong = computed(() => rows.value.filter((r) => !r.custom).length >= MAX_TAMPIL);

/** Panel dipasang di body: z-index-nya harus di atas lapisan yang memuat isian (popup, drawer PrimeVue). */
function zDiAtas(el: HTMLElement) {
  let z = 99999;
  for (let n: HTMLElement | null = el; n; n = n.parentElement) {
    const v = Number.parseInt(getComputedStyle(n).zIndex, 10);
    if (Number.isFinite(v) && v >= z) z = v + 1;
  }
  return z;
}
function letakkan() {
  const el = wrapEl.value;
  if (!el) return;
  const r = el.getBoundingClientRect();
  const bawah = window.innerHeight - r.bottom - 8;
  const atas = r.top - 8;
  const above = bawah < 220 && atas > bawah;
  const maxHeight = Math.max(160, Math.min(300, above ? atas : bawah));
  pos.value = { top: above ? r.top - 4 : r.bottom + 4, left: r.left, width: Math.max(r.width, 240), maxHeight, above, z: zDiAtas(el) };
}
function onWindow() {
  if (open.value) letakkan();
}

function buka() {
  if (props.disabled || open.value) return;
  open.value = true;
  typing.value = false;
  query.value = '';
  active.value = rows.value.findIndex((o) => o.value === props.modelValue);
  letakkan();
  window.addEventListener('scroll', onWindow, true);
  window.addEventListener('resize', onWindow);
  nextTick(() => {
    inputEl.value?.select();
    gulirKeAktif();
  });
}
function tutup() {
  open.value = false;
  typing.value = false;
  query.value = '';
  window.removeEventListener('scroll', onWindow, true);
  window.removeEventListener('resize', onWindow);
}
onBeforeUnmount(tutup);

function pilih(row: Row) {
  if (row.disabled) return;
  emit('update:modelValue', row.value);
  tutup();
}

function onInput(e: Event) {
  query.value = (e.target as HTMLInputElement).value;
  typing.value = true;
  if (!open.value) {
    open.value = true;
    letakkan();
    window.addEventListener('scroll', onWindow, true);
    window.addEventListener('resize', onWindow);
  }
  active.value = rows.value.findIndex((r) => !r.disabled);
}

function geser(arah: 1 | -1) {
  if (!open.value) return buka();
  const n = rows.value.length;
  if (!n) return;
  let i = active.value;
  for (let k = 0; k < n; k++) {
    i = (i + arah + n) % n;
    if (!rows.value[i].disabled) break;
  }
  active.value = i;
  nextTick(gulirKeAktif);
}
function gulirKeAktif() {
  const el = listEl.value?.querySelector<HTMLElement>(`[data-idx="${active.value}"]`);
  el?.scrollIntoView({ block: 'nearest' });
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    geser(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    geser(-1);
  } else if (e.key === 'Enter') {
    if (!open.value) return;
    e.preventDefault();
    const row = rows.value[active.value];
    if (row) pilih(row);
    else if (props.allowCustom && typing.value) {
      emit('update:modelValue', query.value.trim());
      tutup();
    }
  } else if (e.key === 'Escape' && open.value) {
    e.preventDefault();
    e.stopPropagation();
    tutup();
  }
}

function onBlur() {
  // Nilai ketikan bebas tetap dipakai kalau allowCustom. Kalau cocok dengan salah satu pilihan, pakai pilihan itu.
  if (props.allowCustom && typing.value) {
    const q = norm(query.value);
    const cocok = props.options.find((o) => norm(o.label) === q);
    emit('update:modelValue', cocok ? cocok.value : query.value.trim());
  }
  tutup();
  emit('blur');
}

watch(
  () => props.disabled,
  (d) => d && tutup()
);
</script>

<template>
  <div ref="wrapEl" class="ss-wrap" :class="{ 'is-open': open, 'is-disabled': disabled }">
    <input
      :id="id"
      ref="inputEl"
      class="form-input ss-input"
      :class="{ 'is-invalid': invalid }"
      :value="shownText"
      :placeholder="open ? 'Ketik untuk mencari' : placeholder"
      :disabled="disabled"
      :maxlength="maxlength"
      :aria-label="ariaLabel"
      role="combobox"
      autocomplete="off"
      aria-autocomplete="list"
      :aria-expanded="open"
      :aria-controls="listId"
      :aria-activedescendant="open && active >= 0 ? `${uid}-${active}` : undefined"
      @mousedown="buka"
      @input="onInput"
      @keydown="onKeydown"
      @blur="onBlur"
    />
    <i class="pi ss-chevron" :class="open ? 'pi-search' : 'pi-chevron-down'" aria-hidden="true"></i>
    <Teleport to="body">
      <div
        v-if="open"
        class="ss-panel"
        :class="{ above: pos.above }"
        :style="{ top: `${pos.top}px`, left: `${pos.left}px`, width: `${pos.width}px`, maxHeight: `${pos.maxHeight}px`, zIndex: pos.z }"
        @mousedown.prevent
      >
        <ul :id="listId" ref="listEl" class="ss-list" role="listbox">
          <li
            v-for="(o, i) in rows"
            :id="`${uid}-${i}`"
            :key="`${o.custom ? 'c' : 'o'}-${o.value}`"
            :data-idx="i"
            class="ss-row"
            :class="{ active: i === active, selected: !o.custom && o.value === modelValue, disabled: o.disabled, custom: o.custom }"
            role="option"
            :aria-selected="!o.custom && o.value === modelValue"
            :aria-disabled="o.disabled || undefined"
            @mouseenter="!o.disabled && (active = i)"
            @click="pilih(o)"
          >
            <span class="ss-text">
              <span class="ss-label">{{ o.label }}</span>
              <span v-if="o.sub" class="ss-sub">{{ o.sub }}</span>
            </span>
            <i v-if="!o.custom && o.value === modelValue" class="pi pi-check ss-check" aria-hidden="true"></i>
          </li>
          <li v-if="!rows.length" class="ss-empty">{{ emptyText }}</li>
          <li v-if="terpotong" class="ss-empty">Ketik untuk mempersempit pilihan.</li>
        </ul>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.ss-wrap { position: relative; width: 100%; min-width: 0; }
.ss-input {
  height: 36px;
  width: 100%;
  padding: 0 30px 0 10px;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  font-size: 0.82rem;
  color: #0f172a;
  background: #fff;
  outline: none;
  cursor: pointer;
  text-overflow: ellipsis;
  transition: all 140ms ease;
}
.ss-wrap.is-open .ss-input { cursor: text; }
.ss-input:focus { border-color: #034693; box-shadow: 0 0 0 3px rgba(3, 70, 147, 0.15); }
.ss-input:disabled { background: #f8fafc; color: #64748b; cursor: not-allowed; }
.ss-input.is-invalid { border-color: #ef4444; }
.ss-input.is-invalid:focus { border-color: #dc2626; box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.15); }
.ss-input::placeholder { color: #94a3b8; }
.ss-chevron { position: absolute; right: 11px; top: 50%; transform: translateY(-50%); font-size: 11px; color: #64748b; pointer-events: none; }
</style>

<style>
/* Panel dipasang di body, jadi gayanya tidak scoped. */
.ss-panel {
  position: fixed;
  z-index: 99999;
  display: flex;
  flex-direction: column;
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  box-shadow: 0 12px 32px -4px rgba(15, 23, 42, 0.16), 0 6px 12px -4px rgba(15, 23, 42, 0.08);
  overflow: hidden;
}
.ss-panel.above { transform: translateY(-100%); }
.ss-list { list-style: none; margin: 0; padding: 4px; overflow-y: auto; }
.ss-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border-radius: 7px; cursor: pointer; font-size: 0.82rem; color: #0f172a; }
.ss-row.active { background: #eff6ff; }
.ss-row.selected { font-weight: 600; color: #034693; }
.ss-row.disabled { color: #94a3b8; cursor: not-allowed; }
.ss-row.custom { color: #034693; font-style: italic; }
.ss-text { display: flex; flex-direction: column; min-width: 0; }
.ss-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ss-sub { font-size: 0.72rem; color: #64748b; font-weight: 400; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ss-check { font-size: 11px; color: #034693; flex: none; }
.ss-empty { padding: 8px 10px; font-size: 0.78rem; color: #64748b; }
</style>
