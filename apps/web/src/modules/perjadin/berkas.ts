/** Alat berkas lampiran perjalanan dinas, dipakai form dokumen pendukung dan dokumen SPJ. */
import { ApiClientError, fetchApiBlob } from '../../services/api';

export interface Lampiran {
  id: string;
  documentType: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
}
export type Ekstensi = 'pdf' | 'jpg' | 'png' | 'webp';

export const MAKS_BYTES = 4 * 1024 * 1024;
export const ACCEPT = '.pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp';
export const MIME: Record<Ekstensi, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const DARI_MIME: Record<string, Ekstensi> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const DARI_NAMA: Record<string, Ekstensi> = { pdf: 'pdf', jpg: 'jpg', jpeg: 'jpg', png: 'png', webp: 'webp' };

export const pesanGalat = (err: unknown, cadangan: string) => (err instanceof ApiClientError ? err.message : cadangan);

/** Jenis berkas yang boleh, atau alasan ditolak. */
export function periksaBerkas(f: File): { ext: Ekstensi } | { tolak: string } {
  const ext = DARI_MIME[f.type] ?? DARI_NAMA[f.name.split('.').pop()?.toLowerCase() ?? ''];
  if (!ext) return { tolak: `${f.name} bukan PDF atau gambar.` };
  if (f.size > MAKS_BYTES) return { tolak: `${f.name} lebih dari 4 MB.` };
  return { ext };
}

export function dataUrl(f: File, ext: Ekstensi) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(`data:${MIME[ext]};base64,${String(reader.result).split(',')[1] ?? ''}`);
    reader.onerror = () => reject(new Error(`${f.name} tidak bisa dibaca.`));
    reader.readAsDataURL(f);
  });
}

export function bukaBerkas(blob: Blob) {
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
export async function bukaLampiran(id: string) {
  const { blob } = await fetchApiBlob(`/reports/attachments/${id}/file`);
  bukaBerkas(blob);
}
