import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from './prisma.js';
import { AppError } from '../middleware/auth.js';

/**
 * FIN-41 Upload Bukti: komponen penyimpanan file bersama untuk semua modul (security.md bagian 9).
 *
 * - Jenis file ditentukan dari isi file (magic bytes). Tipe yang dikirim browser harus cocok dengan isinya.
 * - Jenis dan ukuran: JPG, PNG, WebP, PDF, maksimal 4 MB. TODO konfirmasi di FIN-41; sampai dikonfirmasi
 *   memakai aturan yang sudah berjalan untuk bukti pembayaran pendapatan.
 * - File disimpan di luar folder publik (STORAGE_DIR, bawaan storage/private-uploads) dengan nama acak.
 *   Nama asli hanya disimpan sebagai data. Isi file tidak pernah dicatat ke log.
 */

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export type AllowedMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
const EXT: Record<AllowedMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};
export const ALLOWED_UPLOAD_LABEL = 'JPG, PNG, WebP, atau PDF';

/** Subfolder penyimpanan. `payment-proofs` dipertahankan supaya file bukti pendapatan lama tetap terbaca. */
export type StorageBucket = 'payment-proofs' | 'attachments';

/** Mengenali jenis file dari byte awal. Mengembalikan null kalau bukan jenis yang diizinkan. */
export function detectMimeFromBytes(buf: Buffer): AllowedMime | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

function normalizeDeclaredMime(raw: string): string {
  const m = raw.trim().toLowerCase();
  return m === 'image/jpg' ? 'image/jpeg' : m;
}

export function storageRoot(): string {
  const configured = process.env.STORAGE_DIR?.trim();
  const cwd = process.cwd();
  const repoRoot = cwd.endsWith(`${path.sep}apps${path.sep}api`) ? path.resolve(cwd, '../..') : cwd;
  return configured ? path.resolve(repoRoot, configured) : path.join(repoRoot, 'storage', 'private-uploads');
}

function bucketDir(bucket: StorageBucket): string {
  const dir = path.join(storageRoot(), bucket);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Path aman untuk storageKey: hanya nama file, tidak bisa keluar dari folder bucket. */
function filePath(bucket: StorageBucket, storageKey: string): string {
  return path.join(bucketDir(bucket), path.basename(storageKey));
}

export interface ValidatedUpload {
  buffer: Buffer;
  mimeType: AllowedMime;
  ext: string;
}

/**
 * Memeriksa data URL base64: format, ukuran, dan jenis file dari isinya.
 * Kode error dipertahankan dari komponen bukti pembayaran lama supaya klien yang ada tidak berubah.
 */
export function validateDataUrl(dataUrl: string): ValidatedUpload {
  const match = dataUrl.trim().match(/^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new AppError(400, 'INVALID_PROOF_FILE', `Format file tidak valid. Unggah ${ALLOWED_UPLOAD_LABEL}.`);
  }
  const declared = normalizeDeclaredMime(match[1]);
  if (!(declared in EXT)) {
    throw new AppError(400, 'UNSUPPORTED_PROOF_TYPE', `Jenis file tidak didukung. Gunakan ${ALLOWED_UPLOAD_LABEL}.`);
  }
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0) throw new AppError(400, 'EMPTY_PROOF_FILE', 'File kosong.');
  if (buffer.length > MAX_UPLOAD_BYTES) throw new AppError(400, 'PROOF_TOO_LARGE', 'Ukuran file maksimal 4 MB.');

  const detected = detectMimeFromBytes(buffer);
  if (!detected) {
    throw new AppError(400, 'UNSUPPORTED_PROOF_TYPE', `Isi file bukan ${ALLOWED_UPLOAD_LABEL}.`);
  }
  if (detected !== declared) {
    throw new AppError(400, 'FILE_TYPE_MISMATCH', 'Jenis file tidak sesuai dengan isinya.');
  }
  return { buffer, mimeType: detected, ext: EXT[detected] };
}

function safeDisplayName(fileName: string | undefined, fallbackBase: string, ext: string): string {
  const cleaned = (fileName || '').replace(/[\\/\r\n\t]/g, '_').replace(/[^\p{L}\p{N} ._()-]/gu, '').trim();
  const base = cleaned || `${fallbackBase.replace(/[^a-zA-Z0-9_-]/g, '-')}.${ext}`;
  return base.slice(0, 140);
}

export interface SaveAttachmentParams {
  bucket: StorageBucket;
  module: string;
  entityId: string;
  documentType: string;
  dataUrl: string;
  fileName?: string;
  fallbackName: string;
  storagePrefix: string;
  uploadedById: string;
  uploadedByName: string;
  /** true: lampiran lama dengan module, entityId, dan documentType yang sama dihapus (satu bukti per dokumen). */
  replaceExisting?: boolean;
}

/** Menyimpan file ke penyimpanan privat dan mencatatnya di FileAttachment. */
export async function saveAttachment(params: SaveAttachmentParams) {
  const { buffer, mimeType, ext } = validateDataUrl(params.dataUrl);
  const storageKey = `${params.storagePrefix}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
  fs.writeFileSync(filePath(params.bucket, storageKey), buffer, { flag: 'wx' });

  try {
    if (params.replaceExisting) {
      await removeAttachments(params.bucket, { module: params.module, entityId: params.entityId, documentType: params.documentType });
    }
    const saved = await prisma.fileAttachment.create({
      data: {
        displayName: safeDisplayName(params.fileName, params.fallbackName, ext),
        storageKey,
        mimeType,
        sizeBytes: buffer.length,
        module: params.module,
        entityId: params.entityId,
        documentType: params.documentType,
        verificationStatus: 'VERIFIED',
        uploadedById: params.uploadedById,
        uploadedByName: params.uploadedByName,
      },
    });
    return saved;
  } catch (err) {
    // Jangan tinggalkan file yatim kalau pencatatan gagal.
    fs.rmSync(filePath(params.bucket, storageKey), { force: true });
    throw err;
  }
}

/** Menghapus lampiran (file dan catatan) yang cocok dengan filter. */
export async function removeAttachments(
  bucket: StorageBucket,
  where: { id?: string; module?: string; entityId?: string | { in: string[] }; documentType?: string }
) {
  const rows = await prisma.fileAttachment.findMany({ where });
  for (const row of rows) fs.rmSync(filePath(bucket, row.storageKey), { force: true });
  if (rows.length) await prisma.fileAttachment.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  return rows.length;
}

/**
 * Menghapus file dari penyimpanan berdasarkan storageKey. Dipakai setelah transaksi database yang menghapus
 * catatan FileAttachment berhasil, supaya file tidak tertinggal.
 */
export function deleteStoredFiles(bucket: StorageBucket, storageKeys: string[]) {
  for (const key of storageKeys) fs.rmSync(filePath(bucket, key), { force: true });
}

/** Membaca isi file lampiran. 404 kalau file tidak ada di penyimpanan. */
export function readAttachmentFile(bucket: StorageBucket, storageKey: string): Buffer {
  const p = filePath(bucket, storageKey);
  if (!fs.existsSync(p)) throw new AppError(404, 'PROOF_FILE_MISSING', 'File tidak ditemukan di penyimpanan.');
  return fs.readFileSync(p);
}

/** Header unduhan yang aman: nama file di-encode, konten tidak dieksekusi browser sebagai halaman. */
export function attachmentHeaders(att: { mimeType: string; displayName: string; sizeBytes: number }, inline = true) {
  const asciiName = att.displayName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return {
    'Content-Type': att.mimeType,
    'Content-Length': String(att.sizeBytes),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(att.displayName)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  };
}
