import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { saveAttachment, readAttachmentFile, removeAttachments, attachmentHeaders } from '../../shared/file-upload.js';
import { getAttachmentTarget, listAttachmentTargets, type AttachmentTarget } from './registry.js';

/**
 * FIN-41 lampiran umum. Dipasang di /reports/attachments (di bawah requireAuth modul reports).
 * Sebelumnya endpoint ini hanya mencatat data lampiran tanpa menyimpan file.
 */
export const attachmentsRouter = Router();

const NOT_FOUND = () => new AppError(404, 'ATTACHMENT_NOT_FOUND', 'Lampiran atau dokumen tidak ditemukan.');

/** Menjalankan requirePermission untuk permission yang baru diketahui dari target (aturan Auditor ikut berlaku). */
function checkOne(req: Request, permission: string): Promise<void> {
  return new Promise((resolve, reject) => {
    requirePermission(permission)(req, {} as Response, (err?: unknown) => (err ? reject(err) : resolve()));
  });
}

/** Daftar permission: cukup salah satu. Kalau semuanya ditolak, pesan penolakan yang pertama dipakai. */
async function checkPermission(req: Request, permission: string | readonly string[]): Promise<void> {
  const list = typeof permission === 'string' ? [permission] : permission;
  let first: unknown = null;
  for (const p of list) {
    try {
      await checkOne(req, p);
      return;
    } catch (err) {
      first ??= err;
    }
  }
  throw first ?? new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin.');
}

function resolveTarget(module: string): AttachmentTarget {
  const target = getAttachmentTarget(module);
  if (!target) throw new AppError(400, 'UNKNOWN_ATTACHMENT_TARGET', 'Jenis dokumen untuk lampiran tidak dikenal.');
  return target;
}

async function checkCanModify(req: Request, target: AttachmentTarget, documentType: string, entityId: string, action: 'upload' | 'delete') {
  if (!target.canModify) return;
  const reason = await target.canModify({ roleCode: req.user!.roleCode, documentType, entityId, action, user: req.user! });
  if (reason) throw new AppError(403, 'ATTACHMENT_NOT_ALLOWED', reason);
}

/** Dokumen harus ada dan, untuk role unit, milik unit akun. Selain itu dibalas 404 yang sama. */
async function loadOwnedDocument(req: Request, target: AttachmentTarget, entityId: string) {
  const owner = await target.loadOwner(entityId);
  if (!owner) throw NOT_FOUND();
  if (isUnitScopedRole(req.user!.roleCode) && owner.businessUnitId !== req.user!.businessUnitId) throw NOT_FOUND();
  return owner;
}

function serialize(att: any) {
  return {
    id: att.id,
    module: att.module,
    entityId: att.entityId,
    documentType: att.documentType,
    displayName: att.displayName,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
    uploadedByName: att.uploadedByName,
    createdAt: att.createdAt.toISOString(),
  };
}

const moduleSchema = z.string().trim().min(2).max(40);
const entityIdSchema = z.string().trim().min(1).max(64);

const uploadSchema = z
  .object({
    module: moduleSchema,
    entityId: entityIdSchema,
    documentType: z.string().trim().min(2).max(40).default('SUPPORTING_DOC'),
    fileName: z.string().trim().min(1).max(200).optional(),
    dataUrl: z.string().min(10).max(6_000_000),
  })
  .strict();

const listQuerySchema = z.object({ module: moduleSchema, entityId: entityIdSchema }).strict();

/** Daftar target untuk form lampiran di halaman Admin. */
attachmentsRouter.get('/targets', requirePermission('admin:view'), (req, res) => {
  res.json({
    success: true,
    data: listAttachmentTargets().map((t) => ({ module: t.module, label: t.label, documentTypes: t.documentTypes })),
    meta: { requestId: req.requestId },
  });
});

attachmentsRouter.get('/', async (req, res, next) => {
  try {
    const q = listQuerySchema.parse(req.query);
    const target = resolveTarget(q.module);
    await checkPermission(req, target.viewPermission);
    await loadOwnedDocument(req, target, q.entityId);
    const rows = await prisma.fileAttachment.findMany({
      where: { module: target.module, entityId: q.entityId },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: rows.map(serialize), meta: { total: rows.length, requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

attachmentsRouter.post('/', async (req, res, next) => {
  try {
    const body = uploadSchema.parse(req.body);
    const target = resolveTarget(body.module);
    await checkPermission(req, target.uploadPermission);
    if (!target.documentTypes.includes(body.documentType)) {
      throw new AppError(400, 'UNKNOWN_DOCUMENT_TYPE', `Jenis lampiran untuk ${target.label}: ${target.documentTypes.join(', ')}.`);
    }
    const owner = await loadOwnedDocument(req, target, body.entityId);
    await checkCanModify(req, target, body.documentType, body.entityId, 'upload');

    const saved = await saveAttachment({
      bucket: 'attachments',
      module: target.module,
      entityId: body.entityId,
      documentType: body.documentType,
      dataUrl: body.dataUrl,
      fileName: body.fileName,
      fallbackName: `lampiran-${owner.docNumber}`,
      storagePrefix: 'att',
      uploadedById: req.user!.userId,
      uploadedByName: req.user!.fullName,
    });

    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'ATTACHMENT_UPLOADED',
      module: target.module,
      entityType: 'FileAttachment',
      entityId: saved.id,
      entityCode: owner.docNumber,
      summary: `Mengunggah lampiran "${saved.displayName}" (${(saved.sizeBytes / 1024).toFixed(1)} KB) ke ${owner.docNumber}`,
      afterData: { documentType: saved.documentType, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes, entityId: saved.entityId },
      requestId: req.requestId,
    });

    res.status(201).json({ success: true, data: serialize(saved), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Lampiran yang dibuka lewat endpoint ini harus milik target terdaftar; bukti pendapatan tidak bisa dibuka di sini. */
async function loadAttachmentForRequest(req: Request, permission: 'view' | 'upload') {
  const id = entityIdSchema.parse(req.params.id);
  const att = await prisma.fileAttachment.findUnique({ where: { id } });
  if (!att) throw NOT_FOUND();
  const target = getAttachmentTarget(att.module);
  if (!target) throw NOT_FOUND();
  await checkPermission(req, permission === 'view' ? target.viewPermission : target.uploadPermission);
  const owner = await loadOwnedDocument(req, target, att.entityId);
  return { att, target, owner };
}

attachmentsRouter.get('/:id/file', async (req, res, next) => {
  try {
    const { att } = await loadAttachmentForRequest(req, 'view');
    const buffer = readAttachmentFile('attachments', att.storageKey);
    res.set(attachmentHeaders({ ...att, sizeBytes: buffer.length }, req.query.download !== '1'));
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

attachmentsRouter.delete('/:id', async (req, res, next) => {
  try {
    const { att, target, owner } = await loadAttachmentForRequest(req, 'upload');
    await checkCanModify(req, target, att.documentType, att.entityId, 'delete');
    await removeAttachments('attachments', { id: att.id });
    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'ATTACHMENT_DELETED',
      module: target.module,
      entityType: 'FileAttachment',
      entityId: att.id,
      entityCode: owner.docNumber,
      summary: `Menghapus lampiran "${att.displayName}" dari ${owner.docNumber}`,
      beforeData: serialize(att),
      requestId: req.requestId,
    });
    res.json({ success: true, data: { id: att.id }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
