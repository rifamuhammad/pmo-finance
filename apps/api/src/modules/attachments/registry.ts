import { prisma } from '../../shared/prisma.js';

/**
 * FIN-41: daftar dokumen yang boleh diberi lampiran lewat endpoint lampiran umum.
 *
 * Setiap target menentukan permission untuk mengunggah dan melihat, serta cara mencari unit pemilik dokumen
 * supaya role unit hanya bisa membuka lampiran unitnya sendiri. Fitur lain (misalnya Pengajuan Biaya FIN-25
 * atau Block Grant FIN-22/23) cukup memanggil `registerAttachmentTarget` di modulnya. Bukti pembayaran
 * pendapatan tidak lewat daftar ini; endpointnya ada di modul Pendapatan.
 */
export interface AttachmentOwner {
  businessUnitId: string | null;
  docNumber: string;
}

export interface AttachmentTarget {
  /** Nilai FileAttachment.module, huruf besar. */
  module: string;
  label: string;
  documentTypes: readonly string[];
  /** Satu permission, atau daftar yang cukup salah satunya. */
  uploadPermission: string | readonly string[];
  viewPermission: string | readonly string[];
  loadOwner: (entityId: string) => Promise<AttachmentOwner | null>;
  /**
   * Aturan tambahan saat mengunggah atau menghapus, misalnya jenis lampiran yang hanya boleh untuk role tertentu.
   * Mengembalikan pesan penolakan, atau null kalau boleh.
   */
  canModify?: (ctx: {
    roleCode: string;
    documentType: string;
    entityId: string;
    action: 'upload' | 'delete';
    user: NonNullable<Express.Request['user']>;
  }) => Promise<string | null>;
}

const targets = new Map<string, AttachmentTarget>();

export function registerAttachmentTarget(target: AttachmentTarget): void {
  if (!/^[A-Z][A-Z0-9_]{1,39}$/.test(target.module)) {
    throw new Error(`Nama module lampiran tidak valid: ${target.module}`);
  }
  targets.set(target.module, target);
}

export function getAttachmentTarget(module: string): AttachmentTarget | undefined {
  return targets.get(module);
}

export function listAttachmentTargets(): AttachmentTarget[] {
  return [...targets.values()];
}

// ---------------------------------------------------------------------------
// Target bawaan: Pengadaan dan Pengeluaran yang sudah ada di main.
// ---------------------------------------------------------------------------
registerAttachmentTarget({
  module: 'PURCHASE_REQUEST',
  label: 'Pengadaan: Purchase Request',
  documentTypes: ['SUPPORTING_DOC', 'QUOTATION'],
  uploadPermission: 'procurement:create',
  viewPermission: 'procurement:view',
  loadOwner: async (id) =>
    prisma.purchaseRequest.findUnique({ where: { id }, select: { businessUnitId: true, docNumber: true } }),
});

registerAttachmentTarget({
  module: 'PURCHASE_ORDER',
  label: 'Pengadaan: Purchase Order',
  documentTypes: ['SUPPORTING_DOC', 'QUOTATION', 'INVOICE'],
  uploadPermission: 'procurement:create',
  viewPermission: 'procurement:view',
  loadOwner: async (id) =>
    prisma.purchaseOrder.findUnique({ where: { id }, select: { businessUnitId: true, docNumber: true } }),
});

registerAttachmentTarget({
  module: 'EXPENSE',
  label: 'Pengeluaran',
  documentTypes: ['SUPPORTING_DOC', 'PAYMENT_PROOF', 'INVOICE'],
  uploadPermission: 'expense:create',
  viewPermission: 'expense:view',
  loadOwner: async (id) => prisma.expense.findUnique({ where: { id }, select: { businessUnitId: true, docNumber: true } }),
});
