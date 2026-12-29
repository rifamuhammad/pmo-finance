import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { toNumber, addMoney } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requireAuth, requirePermission } from '../../middleware/auth.js';
import {
  MODULE,
  ENTITY_TYPE,
  STATUS,
  ALL_STATUSES,
  EDITABLE_STATUSES,
  blockGrantInclude,
  serialize,
  snapshot,
  actor,
  type BlockGrantWithBank,
} from './shared.js';
import { blockGrantReconciliationRouter, getMatchedLines } from './reconciliation.js';
import { auditBlockGrantJournals, postHistoricalBlockGrantJournal } from './journal.js';

/**
 * FIN-22 Block Grant: input, daftar, ubah, ajukan ke rekonsiliasi. Tampil sebagai panel di menu Rekonsiliasi Bank.
 * Rekonsiliasi dan approval GM PMO (FIN-23) ada di ./reconciliation.ts.
 * Standar keamanan: docs/iterasi-1/security.md.
 */
export const blockGrantRouter = Router();
blockGrantRouter.use(requireAuth);

const moneySchema = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'Nominal harus angka positif dengan maksimal 2 angka desimal.')
  .refine((v) => Number(v) > 0, 'Nominal harus lebih dari 0.');

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal harus YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)), 'Tanggal tidak valid.');

const blockGrantInputSchema = z
  .object({
    fiscalYear: z.number().int().min(2020, 'Tahun anggaran tidak valid.').max(2100, 'Tahun anggaran tidak valid.'),
    stage: z.string().trim().min(1, 'Tahap atau termin wajib diisi.').max(100),
    receivedDate: dateSchema,
    amount: moneySchema,
    bankAccountId: z.string().uuid('Rekening penerima tidak valid.'),
    description: z.string().trim().max(1000).optional().nullable(),
  })
  .strict();

const updateSchema = blockGrantInputSchema.partial().strict();

const listQuerySchema = z.object({
  fiscalYear: z.coerce.number().int().min(2020).max(2100).optional(),
  status: z.enum(ALL_STATUSES).optional(),
  search: z.string().trim().max(100).optional(),
});

const idParamSchema = z.object({ id: z.string().uuid('ID block grant tidak valid.') });

async function assertActiveBankAccount(tx: Prisma.TransactionClient, bankAccountId: string): Promise<void> {
  const account = await tx.bankAccount.findUnique({ where: { id: bankAccountId }, select: { isActive: true } });
  if (!account || !account.isActive) {
    throw new AppError(400, 'BANK_ACCOUNT_INVALID', 'Rekening penerima tidak ditemukan atau sudah nonaktif.');
  }
}

async function nextCode(tx: Prisma.TransactionClient, fiscalYear: number): Promise<string> {
  const prefix = `BG-${fiscalYear}-`;
  const last = await tx.blockGrant.findFirst({
    where: { code: { startsWith: prefix } },
    orderBy: { code: 'desc' },
    select: { code: true },
  });
  const lastSeq = last ? Number.parseInt(last.code.slice(prefix.length), 10) || 0 : 0;
  return `${prefix}${String(lastSeq + 1).padStart(3, '0')}`;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

async function findOrThrow(id: string): Promise<BlockGrantWithBank> {
  const bg = await prisma.blockGrant.findUnique({ where: { id }, include: blockGrantInclude });
  if (!bg) {
    throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Data block grant tidak ditemukan.');
  }
  return bg;
}

// -------------------------------------------------------------
// GET /block-grants : daftar dan ringkasan per tahun
// -------------------------------------------------------------
blockGrantRouter.get('/', requirePermission('blockgrant:view'), async (req, res, next) => {
  try {
    const query = listQuerySchema.parse(req.query);
    const where: Prisma.BlockGrantWhereInput = {};
    if (query.fiscalYear) where.fiscalYear = query.fiscalYear;
    if (query.status) where.status = query.status;
    if (query.search) {
      where.OR = [
        { code: { contains: query.search, mode: 'insensitive' } },
        { stage: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const rows = await prisma.blockGrant.findMany({
      where,
      include: blockGrantInclude,
      orderBy: [{ fiscalYear: 'desc' }, { receivedDate: 'desc' }, { code: 'desc' }],
    });

    const totalsByYear = new Map<number, string>();
    for (const row of rows) {
      totalsByYear.set(row.fiscalYear, addMoney(totalsByYear.get(row.fiscalYear) ?? '0', row.amount));
    }

    res.json({
      success: true,
      data: rows.map(serialize),
      meta: {
        total: rows.length,
        requestId: req.requestId,
        summary: {
          totalAmount: toNumber(addMoney(...rows.map((r) => r.amount))),
          countDraft: rows.filter((r) => r.status === STATUS.DRAFT).length,
          countMenungguRekonsiliasi: rows.filter((r) => r.status === STATUS.MENUNGGU_REKONSILIASI).length,
          countBelumSesuai: rows.filter((r) => r.status === STATUS.BELUM_SESUAI).length,
          countMenungguApproval: rows.filter((r) => r.status === STATUS.SESUAI || r.status === STATUS.MENUNGGU_APPROVAL_GM).length,
          countDisetujui: rows.filter((r) => r.status === STATUS.DISETUJUI).length,
          totalDisetujui: toNumber(addMoney(...rows.filter((r) => r.status === STATUS.DISETUJUI).map((r) => r.amount))),
          byYear: [...totalsByYear.entries()]
            .sort((a, b) => b[0] - a[0])
            .map(([fiscalYear, total]) => ({ fiscalYear, totalAmount: toNumber(total) })),
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// GET /block-grants/options : pilihan rekening penerima untuk form
// -------------------------------------------------------------
blockGrantRouter.get('/options', requirePermission('blockgrant:view'), async (req, res, next) => {
  try {
    const bankAccounts = await prisma.bankAccount.findMany({
      where: { isActive: true },
      select: { id: true, code: true, bankName: true, accountNumberMasked: true, accountHolder: true },
      orderBy: { code: 'asc' },
    });
    // Tahun yang DRAUK-nya sudah diimpor. Block grant hanya bisa dibagi ke unit kalau DRAUK tahun anggarannya ada,
    // jadi form memakai tahun DRAUK terbaru sebagai nilai awal dan memberi tahu kalau tahun yang dipilih belum punya DRAUK.
    const drauks = await prisma.budget.findMany({
      where: { isDrauk: true, status: { in: ['APPROVED', 'REVISED'] }, fiscalPeriod: { code: { startsWith: 'FY-' } } },
      select: { fiscalPeriod: { select: { code: true } } },
    });
    const draukYears = [...new Set(drauks.map((d) => Number(d.fiscalPeriod.code.slice(3))).filter((y) => Number.isInteger(y)))].sort((a, b) => b - a);
    res.json({ success: true, data: { bankAccounts, draukYears }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// GET /block-grants/journal-audit : audit jurnal Block Grant historis & status konfigurasi
// -------------------------------------------------------------
blockGrantRouter.get('/journal-audit', requirePermission('accounting:view'), async (req, res, next) => {
  try {
    const data = await auditBlockGrantJournals(prisma);
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const postHistoricalSchema = z
  .object({
    confirmNoManualDuplicate: z.boolean().optional(),
  })
  .strict();

// -------------------------------------------------------------
// POST /block-grants/:id/post-journal : backfill terkendali 1 Block Grant historis (Manager Keuangan)
// -------------------------------------------------------------
blockGrantRouter.post('/:id/post-journal', requirePermission('accounting:manage'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const body = postHistoricalSchema.parse(req.body ?? {});
    const data = await prisma.$transaction((tx) =>
      postHistoricalBlockGrantJournal(tx, id, req.user!, {
        confirmNoManualDuplicate: body.confirmNoManualDuplicate,
        requestId: req.requestId,
      })
    );
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// GET /block-grants/:id : detail dan riwayat perubahan
// -------------------------------------------------------------
blockGrantRouter.get('/:id', requirePermission('blockgrant:view'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const bg = await findOrThrow(id);
    const [history, matchedLines] = await Promise.all([
      prisma.auditLog.findMany({
        where: { module: MODULE, entityType: ENTITY_TYPE, entityId: id },
        select: { id: true, action: true, actorName: true, actorRole: true, summary: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      getMatchedLines(prisma, [id]),
    ]);
    res.json({
      success: true,
      data: { ...serialize(bg), history, matchedLines: matchedLines.get(id) ?? [] },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants : input block grant baru (Draft)
// -------------------------------------------------------------
blockGrantRouter.post('/', requirePermission('blockgrant:create'), async (req, res, next) => {
  try {
    const input = blockGrantInputSchema.parse(req.body);

    let created: BlockGrantWithBank | null = null;
    for (let attempt = 0; attempt < 3 && !created; attempt++) {
      try {
        created = await prisma.$transaction(async (tx) => {
          await assertActiveBankAccount(tx, input.bankAccountId);
          const code = await nextCode(tx, input.fiscalYear);
          const row = await tx.blockGrant.create({
            data: {
              code,
              fiscalYear: input.fiscalYear,
              stage: input.stage,
              receivedDate: new Date(`${input.receivedDate}T00:00:00.000Z`),
              amount: new Prisma.Decimal(input.amount),
              bankAccountId: input.bankAccountId,
              description: input.description || null,
              status: STATUS.DRAFT,
              createdById: req.user!.userId,
              createdByName: req.user!.fullName,
            },
            include: blockGrantInclude,
          });
          await recordAuditLog(
            {
              ...actor(req),
              action: 'BLOCK_GRANT_CREATED',
              module: MODULE,
              entityType: ENTITY_TYPE,
              entityId: row.id,
              entityCode: row.code,
              summary: `Mencatat block grant ${row.code} (${row.stage} ${row.fiscalYear}) senilai Rp ${toNumber(row.amount).toLocaleString('id-ID')}`,
              afterData: snapshot(row),
            },
            tx as typeof prisma
          );
          return row;
        });
      } catch (err) {
        // Dua input bersamaan bisa mendapat nomor yang sama. Ulangi dengan nomor berikutnya.
        if (isUniqueViolation(err) && attempt < 2) continue;
        throw err;
      }
    }

    res.status(201).json({ success: true, data: serialize(created!), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// PATCH /block-grants/:id : ubah data selama belum direkonsiliasi
// -------------------------------------------------------------
blockGrantRouter.patch('/:id', requirePermission('blockgrant:create'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const input = updateSchema.parse(req.body);
    if (Object.keys(input).length === 0) {
      throw new AppError(400, 'NO_CHANGES', 'Tidak ada data yang diubah.');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const before = await tx.blockGrant.findUnique({ where: { id } });
      if (!before) {
        throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Data block grant tidak ditemukan.');
      }
      if (input.bankAccountId) await assertActiveBankAccount(tx, input.bankAccountId);
      if (input.fiscalYear && input.fiscalYear !== before.fiscalYear) {
        throw new AppError(400, 'FISCAL_YEAR_LOCKED', 'Tahun anggaran tidak bisa diubah karena menjadi bagian nomor block grant. Buat data baru bila tahunnya salah.');
      }

      // Ubah hanya jika status masih bisa diubah, dicek atomik supaya tidak bentrok dengan proses rekonsiliasi.
      const result = await tx.blockGrant.updateMany({
        where: { id, status: { in: EDITABLE_STATUSES } },
        data: {
          ...(input.stage !== undefined && { stage: input.stage }),
          ...(input.receivedDate !== undefined && { receivedDate: new Date(`${input.receivedDate}T00:00:00.000Z`) }),
          ...(input.amount !== undefined && { amount: new Prisma.Decimal(input.amount) }),
          ...(input.bankAccountId !== undefined && { bankAccountId: input.bankAccountId }),
          ...(input.description !== undefined && { description: input.description || null }),
          updatedById: req.user!.userId,
          updatedByName: req.user!.fullName,
        },
      });
      if (result.count !== 1) {
        throw new AppError(409, 'BLOCK_GRANT_LOCKED', 'Block grant ini sudah dicocokkan dengan mutasi bank, jadi datanya tidak bisa diubah.');
      }

      const after = await tx.blockGrant.findUniqueOrThrow({ where: { id }, include: blockGrantInclude });
      await recordAuditLog(
        {
          ...actor(req),
          action: 'BLOCK_GRANT_UPDATED',
          module: MODULE,
          entityType: ENTITY_TYPE,
          entityId: id,
          entityCode: after.code,
          summary: `Mengubah data block grant ${after.code}`,
          beforeData: snapshot(before),
          afterData: snapshot(after),
        },
        tx as typeof prisma
      );
      return after;
    });

    res.json({ success: true, data: serialize(updated), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/submit : Draft -> Menunggu Rekonsiliasi
// -------------------------------------------------------------
blockGrantRouter.post('/:id/submit', requirePermission('blockgrant:create'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Permintaan ini tidak memerlukan data tambahan.');
    }

    const submitted = await prisma.$transaction(async (tx) => {
      const before = await tx.blockGrant.findUnique({ where: { id } });
      if (!before) {
        throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Data block grant tidak ditemukan.');
      }
      const result = await tx.blockGrant.updateMany({
        where: { id, status: STATUS.DRAFT },
        data: {
          status: STATUS.MENUNGGU_REKONSILIASI,
          submittedAt: new Date(),
          submittedById: req.user!.userId,
        },
      });
      if (result.count !== 1) {
        throw new AppError(409, 'INVALID_STATUS', 'Block grant ini sudah diajukan sebelumnya. Muat ulang halaman.');
      }
      const after = await tx.blockGrant.findUniqueOrThrow({ where: { id }, include: blockGrantInclude });
      await recordAuditLog(
        {
          ...actor(req),
          action: 'BLOCK_GRANT_SUBMITTED',
          module: MODULE,
          entityType: ENTITY_TYPE,
          entityId: id,
          entityCode: after.code,
          summary: `Mengajukan block grant ${after.code} ke rekonsiliasi`,
          beforeData: { status: before.status },
          afterData: { status: after.status },
        },
        tx as typeof prisma
      );
      return after;
    });

    res.json({ success: true, data: serialize(submitted), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// FIN-23: rekonsiliasi dengan rekening koran dan approval GM PMO.
blockGrantRouter.use(blockGrantReconciliationRouter);
