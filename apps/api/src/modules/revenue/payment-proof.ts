import { prisma } from '../../shared/prisma.js';
import { AppError } from '../../middleware/auth.js';
import { saveAttachment, readAttachmentFile } from '../../shared/file-upload.js';

/**
 * Bukti pembayaran dan bukti invoice pendapatan. Sejak FIN-41 penyimpanan, validasi ukuran, dan pengecekan
 * jenis file dari isinya (magic bytes) memakai komponen bersama `shared/file-upload.ts`.
 */
export async function saveDocumentProofFromDataUrl(params: {
  module: 'REVENUE_PAYMENT' | 'REVENUE_INVOICE';
  documentType: 'PAYMENT_PROOF' | 'INVOICE_PROOF';
  entityId: string;
  docNumber: string;
  dataUrl: string;
  fileName?: string;
  uploadedById: string;
  uploadedByName: string;
}) {
  const saved = await saveAttachment({
    bucket: 'payment-proofs',
    module: params.module,
    entityId: params.entityId,
    documentType: params.documentType,
    dataUrl: params.dataUrl,
    fileName: params.fileName,
    fallbackName: `bukti-${params.docNumber}`,
    storagePrefix: params.module === 'REVENUE_INVOICE' ? 'inv-proof' : 'proof',
    uploadedById: params.uploadedById,
    uploadedByName: params.uploadedByName,
    replaceExisting: true,
  });

  return {
    id: saved.id,
    displayName: saved.displayName,
    mimeType: saved.mimeType,
    sizeBytes: saved.sizeBytes,
    createdAt: saved.createdAt.toISOString(),
  };
}

export async function savePaymentProofFromDataUrl(params: {
  paymentId: string;
  receiptNumber: string;
  dataUrl: string;
  fileName?: string;
  uploadedById: string;
  uploadedByName: string;
}) {
  return saveDocumentProofFromDataUrl({
    module: 'REVENUE_PAYMENT',
    documentType: 'PAYMENT_PROOF',
    entityId: params.paymentId,
    docNumber: params.receiptNumber,
    dataUrl: params.dataUrl,
    fileName: params.fileName,
    uploadedById: params.uploadedById,
    uploadedByName: params.uploadedByName,
  });
}

export async function saveInvoiceProofFromDataUrl(params: {
  invoiceId: string;
  docNumber: string;
  dataUrl: string;
  fileName?: string;
  uploadedById: string;
  uploadedByName: string;
}) {
  return saveDocumentProofFromDataUrl({
    module: 'REVENUE_INVOICE',
    documentType: 'INVOICE_PROOF',
    entityId: params.invoiceId,
    docNumber: params.docNumber,
    dataUrl: params.dataUrl,
    fileName: params.fileName,
    uploadedById: params.uploadedById,
    uploadedByName: params.uploadedByName,
  });
}

async function loadDocumentProofBinary(module: 'REVENUE_PAYMENT' | 'REVENUE_INVOICE', documentType: 'PAYMENT_PROOF' | 'INVOICE_PROOF', entityId: string) {
  const att = await prisma.fileAttachment.findFirst({
    where: { module, entityId, documentType },
    orderBy: { createdAt: 'desc' },
  });
  if (!att) {
    throw new AppError(404, 'PROOF_NOT_FOUND', 'Bukti dokumen belum diunggah untuk transaksi ini.');
  }

  const buffer = readAttachmentFile('payment-proofs', att.storageKey);
  return {
    attachment: att,
    buffer,
  };
}

export async function loadPaymentProofBinary(paymentId: string) {
  return loadDocumentProofBinary('REVENUE_PAYMENT', 'PAYMENT_PROOF', paymentId);
}

export async function loadInvoiceProofBinary(invoiceId: string) {
  return loadDocumentProofBinary('REVENUE_INVOICE', 'INVOICE_PROOF', invoiceId);
}

async function getDocumentProofMap(module: 'REVENUE_PAYMENT' | 'REVENUE_INVOICE', documentType: 'PAYMENT_PROOF' | 'INVOICE_PROOF', entityIds: string[]) {
  if (entityIds.length === 0) return new Map<string, { id: string; displayName: string; mimeType: string; sizeBytes: number }>();
  const list = await prisma.fileAttachment.findMany({
    where: {
      module,
      documentType,
      entityId: { in: entityIds },
    },
    orderBy: { createdAt: 'desc' },
  });

  const map = new Map<string, { id: string; displayName: string; mimeType: string; sizeBytes: number }>();
  for (const att of list) {
    if (!map.has(att.entityId)) {
      map.set(att.entityId, {
        id: att.id,
        displayName: att.displayName,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
      });
    }
  }
  return map;
}

export async function getPaymentProofMap(paymentIds: string[]) {
  return getDocumentProofMap('REVENUE_PAYMENT', 'PAYMENT_PROOF', paymentIds);
}

export async function getInvoiceProofMap(invoiceIds: string[]) {
  return getDocumentProofMap('REVENUE_INVOICE', 'INVOICE_PROOF', invoiceIds);
}
