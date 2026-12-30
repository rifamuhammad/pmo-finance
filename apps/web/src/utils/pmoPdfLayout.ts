import type { jsPDF } from 'jspdf';
export interface LetterheadImages { kop: Uint8Array; footer: Uint8Array }

// A4 dalam mm. Kop selalu selebar 180 mm, termasuk pada laporan mendatar.
export const LETTER_TOP = 47;
export const LETTER_BOTTOM = 24;
export const LETTER_HEADER_END = 10 + 180 * 308 / 1800;

/** Pasang satu kali setelah seluruh halaman (termasuk limpahan AutoTable) terbentuk. */
export function applyLetterhead(doc: jsPDF, { kop, footer }: LetterheadImages) {
  const last = doc.getNumberOfPages();
  const ratio = 22 / 1673;
  for (let page = 1; page <= last; page++) {
    doc.setPage(page);
    const w = doc.internal.pageSize.getWidth();
    const h = doc.internal.pageSize.getHeight();
    const barHeight = (w - 30) * ratio;
    doc.addImage(kop, 'PNG', (w - 180) / 2, 10, 180, LETTER_HEADER_END - 10, 'kop-pmo-utama', 'FAST');
    doc.addImage(footer, 'PNG', 15, h - 9 - barHeight, w - 30, barHeight, 'footer-pmo-utama', 'FAST');
  }
}
