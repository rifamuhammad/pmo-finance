import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { toNumber } from '../../shared/decimal.js';

/**
 * Konstanta dan helper bersama modul Block Grant (FIN-22, FIN-23).
 * Alur status:
 *   DRAFT -> MENUNGGU_REKONSILIASI -> SESUAI -> MENUNGGU_APPROVAL_GM -> DISETUJUI
 *   (di layar: Menunggu Konfirmasi GM dan Dikonfirmasi, FIN-46)
 *                                   \-> BELUM_SESUAI (menunggu konfirmasi PUSLAKEU) -> dicocokkan ulang
 *   GM PMO mengembalikan: MENUNGGU_APPROVAL_GM -> MENUNGGU_REKONSILIASI
 */
export const MODULE = 'BLOCK_GRANT';
export const ENTITY_TYPE = 'BlockGrant';

export const STATUS = {
  DRAFT: 'DRAFT',
  MENUNGGU_REKONSILIASI: 'MENUNGGU_REKONSILIASI',
  BELUM_SESUAI: 'BELUM_SESUAI',
  SESUAI: 'SESUAI',
  MENUNGGU_APPROVAL_GM: 'MENUNGGU_APPROVAL_GM',
  DISETUJUI: 'DISETUJUI',
} as const;

export const ALL_STATUSES = Object.values(STATUS) as [string, ...string[]];

// Data boleh diubah selama belum dicocokkan dengan mutasi bank (usulan FIN-22 dan FIN-23).
// Saat Belum Sesuai, data boleh diperbaiki karena bisa jadi nominal yang diinput yang salah.
export const EDITABLE_STATUSES: string[] = [STATUS.DRAFT, STATUS.MENUNGGU_REKONSILIASI, STATUS.BELUM_SESUAI];

// Status yang perlu ditangani di menu Rekonsiliasi Bank.
export const RECONCILIATION_QUEUE_STATUSES: string[] = [
  STATUS.MENUNGGU_REKONSILIASI,
  STATUS.BELUM_SESUAI,
  STATUS.SESUAI,
  STATUS.MENUNGGU_APPROVAL_GM,
];

export const blockGrantInclude = {
  bankAccount: { select: { id: true, code: true, bankName: true, accountNumberMasked: true, accountHolder: true } },
} satisfies Prisma.BlockGrantInclude;

export type BlockGrantWithBank = Prisma.BlockGrantGetPayload<{ include: typeof blockGrantInclude }>;

export function serialize(bg: BlockGrantWithBank) {
  return {
    id: bg.id,
    code: bg.code,
    fiscalYear: bg.fiscalYear,
    stage: bg.stage,
    receivedDate: bg.receivedDate.toISOString().slice(0, 10),
    amount: toNumber(bg.amount),
    bankAccount: bg.bankAccount,
    description: bg.description,
    status: bg.status,
    canEdit: EDITABLE_STATUSES.includes(bg.status),
    canSubmit: bg.status === STATUS.DRAFT,
    createdById: bg.createdById,
    createdByName: bg.createdByName,
    updatedByName: bg.updatedByName,
    submittedAt: bg.submittedAt,
    reconciledById: bg.reconciledById,
    reconciledByName: bg.reconciledByName,
    reconciledAt: bg.reconciledAt,
    mismatchNote: bg.mismatchNote,
    approvalRequestedAt: bg.approvalRequestedAt,
    approvedByName: bg.approvedByName,
    approvedAt: bg.approvedAt,
    returnNote: bg.returnNote,
    returnedAt: bg.returnedAt,
    createdAt: bg.createdAt,
    updatedAt: bg.updatedAt,
  };
}

export function snapshot(bg: {
  code: string;
  fiscalYear: number;
  stage: string;
  receivedDate: Date;
  amount: Prisma.Decimal;
  bankAccountId: string;
  description: string | null;
  status: string;
}) {
  return {
    code: bg.code,
    fiscalYear: bg.fiscalYear,
    stage: bg.stage,
    receivedDate: bg.receivedDate.toISOString().slice(0, 10),
    amount: bg.amount.toFixed(2),
    bankAccountId: bg.bankAccountId,
    description: bg.description,
    status: bg.status,
  };
}

export function actor(req: Request) {
  return {
    actorId: req.user!.userId,
    actorName: req.user!.fullName,
    actorRole: req.user!.roleCode,
    ipAddress: req.ip ?? null,
    requestId: req.requestId,
  };
}
