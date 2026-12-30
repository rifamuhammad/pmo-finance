<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { kopUrl, footerUrl } from '../utils/pmoLetterhead';
import { paginatePaper } from '../utils/paginatePaper';
import printCss from './pmoPaperPrint.css?inline';

const source = ref<HTMLElement>();
const viewport = ref<HTMLElement>();
const pages = ref<HTMLElement>();
const frame = ref<HTMLElement>();
const page = ref(1);
const count = ref(1);
const zoom = ref(1);
const printError = ref('');
const preparing = ref(false);

function fit() {
  const view = viewport.value;
  const container = pages.value;
  const paper = container?.firstElementChild as HTMLElement | null;
  if (!view || !paper || !container || !frame.value) return;
  const w = parseFloat(getComputedStyle(paper).width);
  const h = parseFloat(getComputedStyle(paper).height);
  const scale = Math.min((view.clientWidth - 20) / w, (view.clientHeight - 20) / h) * zoom.value;
  if (scale <= 0) return;
  frame.value.style.width = w * scale + 'px';
  frame.value.style.height = h * scale + 'px';
  frame.value.style.marginTop = Math.max(0, (view.clientHeight - 20 - h * scale) / 2) + 'px';
  container.style.transform = `scale(${scale}) translateY(-${(page.value - 1) * 100 / count.value}%)`;
  view.scrollTo(0, 0);
}

function layout() {
  if (!source.value || !pages.value) return;
  count.value = paginatePaper(source.value, pages.value, kopUrl, footerUrl);
  page.value = Math.min(page.value, count.value);
  fit();
}
let resize: ResizeObserver;
let changes: MutationObserver;
onMounted(() => {
  resize = new ResizeObserver(fit);
  resize.observe(viewport.value!);
  changes = new MutationObserver(layout);
  changes.observe(source.value!, { subtree: true, childList: true, characterData: true, attributes: true });
  layout();
  void document.fonts.ready.then(layout);
});
onUnmounted(() => { resize?.disconnect(); changes?.disconnect(); });
watch([zoom, page], fit, { flush: 'post' });

async function print() {
  if (!pages.value || preparing.value) return;
  preparing.value = true;
  printError.value = '';
  await document.fonts.ready;
  layout();
  if (!pages.value) return;
  const copy = pages.value.cloneNode(true) as HTMLElement;
  copy.className = 'pmo-print-copy';
  copy.removeAttribute('style');
  const style = document.createElement('style');
  style.textContent = printCss;
  function cleanup() {
    window.removeEventListener('afterprint', cleanup);
    copy.remove();
    style.remove();
    preparing.value = false;
  }
  try {
    document.head.append(style);
    document.body.append(copy);
    await Promise.all(Array.from(copy.querySelectorAll('img'), image => image.decode()));
    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
  } catch {
    cleanup();
    printError.value = 'Gagal memuat dokumen cetak. Periksa koneksi lalu coba lagi.';
  }
}
defineExpose({ print });
</script>

<template>
  <div ref="source" hidden><slot /></div>
  <div v-if="printError" role="alert">{{ printError }}</div>
  <div class="pmo-tools">
    <div class="pmo-controls">
      <template v-if="count > 1">
        <button type="button" aria-label="Halaman sebelumnya" :disabled="page <= 1" @click="page--">‹</button>
        <span aria-live="polite">{{ page }} / {{ count }}</span>
        <button type="button" aria-label="Halaman berikutnya" :disabled="page >= count" @click="page++">›</button>
      </template>
      <button type="button" aria-label="Perkecil" :disabled="zoom <= 1" @click="zoom -= 0.25">−</button>
      <button type="button" aria-label="Pas halaman" title="Tampilkan seluruh halaman" @click="zoom = 1">{{ zoom === 1 ? 'Pas halaman' : Math.round(zoom * 100) + '%' }}</button>
      <button type="button" aria-label="Perbesar" :disabled="zoom >= 3" @click="zoom += 0.25">+</button>
    </div>
    <slot name="actions" />
  </div>
  <div ref="viewport" class="pmo-viewport" aria-label="Pratinjau A4">
    <div ref="frame" class="pmo-frame"><div ref="pages" class="pmo-pages"></div></div>
  </div>
</template>

<style>
.pmo-tools, .pmo-controls { display:flex; align-items:center; gap:6px; }
.pmo-tools { justify-content:space-between; flex-wrap:wrap; gap:8px; }
.pmo-controls { color:#354963; font-size:12px; font-variant-numeric: tabular-nums; }
.pmo-controls button { min-width:32px; height:32px; border-radius:7px; border:1px solid #dbe2ec; background:#fff; color:#153553; font:inherit; cursor:pointer; }
.pmo-controls button[aria-label]:not([title]) { font-size:18px; }
.pmo-controls button:disabled { opacity:.38; cursor:default; }
.pmo-viewport { flex:1; min-height:0; min-width:0; overflow:auto; background:#e7ecf2; border-radius:10px; padding:10px; box-sizing:border-box; }
.pmo-frame { margin:0 auto; overflow:hidden; box-shadow:0 1px 6px #0c264528; }
.pmo-pages { transform-origin:top left; width:210mm; }
.pmo-sheet { width:210mm; height:296.8mm; box-sizing:border-box; background:white; color:#0f172a; padding:10mm 15mm 9mm; position:relative; }
.pmo-sheet > img { display:block; position:absolute; left:15mm; width:180mm; height:auto; }
.pmo-sheet > img:first-child { top:10mm; }
.pmo-sheet > img:last-child { bottom:9mm; }
.pmo-sheet > .pmo-content { position:absolute; top:47mm; left:15mm; width:180mm; height:230mm; display:flow-root; overflow-wrap:anywhere; }
.pmo-content .doc-table { table-layout:auto; }
.pmo-sheet .pmo-content .doc-table .num { white-space:normal; overflow-wrap:anywhere; }
@media (max-width:600px) { .pmo-tools { justify-content:center; } }
</style>
