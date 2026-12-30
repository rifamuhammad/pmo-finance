import { Router, type Request } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { toCents, toNumber, addMoney } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { pushNotification, resolveEntityNotifications, compactParts, shortActorName, formatIdrCompact } from '../../shared/notifications.js';
import { AppError, requirePermission, enforceSeparationOfDuties } from '../../middleware/auth.js';
import {
  MODULE,
  ENTITY_TYPE,
  STATUS,
  RECONCILIATION_QUEUE_STATUSES,
  blockGrantInclude,
  serialize,
  actor,
  type BlockGrantWithBank,
} from './shared.js';
import { postBlockGrantReceipts } from './journal.js';
import { SARAN_TIDAK_COCOK, selisihText, statementSummary } from './statements.js';

/**
 * FIN-23 Rekonsiliasi Block Grant.
 * Dikerjakan dari menu Rekonsiliasi Bank:
 *  - Bendahara mencocokkan block grant dengan mutasi uang masuk di rekening penerima.
 *    Total mutasi sama dengan nominal: Sesuai. Belum ada atau beda: Belum Sesuai, menunggu konfirmasi PUSLAKEU.
 *  - Bendahara mengirim hasil Sesuai ke GM PMO untuk dikonfirmasi.
 *  - GM PMO mengonfirmasi atau mengembalikan dengan catatan.
 * Istilah di layar: Konfirmasi, bukan Setujui (FIN-46). Kode status dan permission tetap.
 * Kandidat mutasi hanya dari rekening koran yang diunggah dari baris block grant itu (BlockGrantStatement), bukan semua upload.
 * Kalau total mutasi tidak sama dengan nominal, block grant tetap belum cocok dan Bendahara diminta mengubah dana
 * block grant atau menambah mutasi rekening (keputusan 23 Des 2026).
 * Mutasi yang dicocokkan ditandai MATCHED dengan matchedEntityType BlockGrant di tabel mutasi bank,
 * sehingga di daftar mutasi Rekonsiliasi Bank baris tersebut tampil sudah cocok.
 * Standar keamanan: docs/iterasi-1/security.md.
 */
export const blockGrantReconciliationRouter = Router();

const idParamSchema = z.object({ id: z.string().uuid('ID block grant tidak valid.') });

const reconcileSchema = z
  .object({
    lineIds: z
      .array(z.string().uuid('ID mutasi tidak valid.'))
      .min(1, 'Pilih minimal satu mutasi bank.')
      .max(20, 'Maksimal 20 mutasi untuk satu block grant.')
      .refine((ids) => new Set(ids).size === ids.length, 'Mutasi yang sama dipilih lebih dari sekali.'),
  })
  .strict();

const noteSchema = z
  .object({
    note: z.string().trim().min(5, 'Catatan minimal 5 karakter.').max(1000, 'Catatan maksimal 1000 karakter.'),
  })
  .strict();

const emptyBodySchema = z.object({}).strict();

const queueQuerySchema = z.object({
  bankAccountId: z.string().uuid().optional(),
  // active: Draft sampai Menunggu Konfirmasi GM. all: termasuk yang sudah Dikonfirmasi (riwayat).
  scope: z.enum(['active', 'all']).default('active'),
});

// Riwayat yang sudah Dikonfirmasi dibatasi supaya panel tetap ringan.
const APPROVED_HISTORY_LIMIT = 50;

// Yang diberi tahu saat block grant Belum Sesuai: pimpinan yang perlu tahu ada dana belum cocok.
const MISMATCH_ALERT_ROLES = ['GM_PMO', 'FINANCE_MANAGER'] as const;
const MISMATCH_ALERT_CATEGORY = 'COMPLIANCE_ALERT';

// Saran otomatis: mutasi masuk dengan nominal sama, paling dekat dengan tanggal terima.
const SUGGEST_MAX_DAYS = 45;

const lineSelect = {
  id: true,
  importId: true,
  transactionDate: true,
  description: true,
  referenceNo: true,
  direction: true,
  amount: true,
  matchStatus: true,
  matchedEntityType: true,
  matchedEntityId: true,
  statementImport: { select: { importNumber: true, periodLabel: true, status: true } },
} satisfies Prisma.BankStatementLineSelect;

type LineRow = Prisma.BankStatementLineGetPayload<{ select: typeof lineSelect }>;

function serializeLine(l: LineRow) {
  return {
    id: l.id,
    transactionDate: l.transactionDate.toISOString().slice(0, 10),
    description: l.description,
    referenceNo: l.referenceNo,
    amount: toNumber(l.amount),
    importNumber: l.statementImport.importNumber,
    periodLabel: l.statementImport.periodLabel,
    importFinalized: l.statementImport.status === 'FINALIZED',
  };
}

export async function getMatchedLines(
  db: Prisma.TransactionClient | typeof prisma,
  blockGrantIds: string[]
): Promise<Map<string, ReturnType<typeof serializeLine>[]>> {
  const map = new Map<string, ReturnType<typeof serializeLine>[]>();
  if (blockGrantIds.length === 0) return map;
  const lines = await db.bankStatementLine.findMany({
    where: { matchedEntityType: ENTITY_TYPE, matchedEntityId: { in: blockGrantIds } },
    select: lineSelect,
    orderBy: { transactionDate: 'asc' },
  });
  for (const l of lines) {
    const key = l.matchedEntityId!;
    map.set(key, [...(map.get(key) ?? []), serializeLine(l)]);
  }
  return map;
}

async function loadBlockGrant(db: Prisma.TransactionClient, id: string): Promise<BlockGrantWithBank> {
  const bg = await db.blockGrant.findUnique({ where: { id }, include: blockGrantInclude });
  if (!bg) throw new AppError(404, 'BLOCK_GRANT_NOT_FOUND', 'Data block grant tidak ditemukan.');
  return bg;
}

/** Ubah status secara atomik: gagal bila status sudah berubah oleh orang lain. */
async function transition(
  db: Prisma.TransactionClient,
  id: string,
  from: string[],
  data: Prisma.BlockGrantUpdateManyMutationInput,
  conflictMessage: string
): Promise<void> {
  const result = await db.blockGrant.updateMany({ where: { id, status: { in: from } }, data });
  if (result.count !== 1) throw new AppError(409, 'INVALID_STATUS', conflictMessage);
}

/**
 * Pemisahan tugas: yang mencatat atau mencocokkan block grant tidak boleh mengonfirmasi atau mengembalikannya.
 * Memakai aturan umum enforceSeparationOfDuties (termasuk ALLOW_SELF_APPROVAL untuk lingkungan dev),
 * dengan pesan yang sesuai istilah Konfirmasi (FIN-46).
 */
function assertNotOwnBlockGrant(bg: BlockGrantWithBank, userId: string): void {
  try {
    enforceSeparationOfDuties(bg.createdById, userId);
    if (bg.reconciledById) enforceSeparationOfDuties(bg.reconciledById, userId);
  } catch (err) {
    if (err instanceof AppError && err.code === 'SEPARATION_OF_DUTIES_VIOLATION') {
      throw new AppError(
        403,
        err.code,
        'Anda yang mencatat atau mencocokkan block grant ini, jadi konfirmasinya harus dilakukan GM PMO dengan akun lain.'
      );
    }
    throw err;
  }
}

/** Tandai peringatan Belum Sesuai sebagai selesai, dipanggil saat block grant akhirnya cocok. */
async function resolveMismatchAlerts(db: Prisma.TransactionClient, blockGrantId: string): Promise<void> {
  await db.notification.updateMany({
    where: { entityType: ENTITY_TYPE, entityId: blockGrantId, category: MISMATCH_ALERT_CATEGORY, isRead: false },
    data: { isRead: true },
  });
}

/** Hitung ulang jumlah cocok dan belum cocok per batch mutasi, sama seperti modul rekonsiliasi. */
async function refreshImportCounts(db: Prisma.TransactionClient, importIds: string[]): Promise<void> {
  for (const importId of new Set(importIds)) {
    const [total, matched] = await Promise.all([
      db.bankStatementLine.count({ where: { importId } }),
      db.bankStatementLine.count({ where: { importId, matchStatus: 'MATCHED' } }),
    ]);
    await db.bankStatementImport.update({ where: { id: importId }, data: { matchedCount: matched, unmatchedCount: total - matched } });
  }
}

/** Lepas mutasi yang dicocokkan ke block grant. Ditolak bila batch mutasinya sudah difinalisasi. */
async function releaseLines(db: Prisma.TransactionClient, blockGrantId: string): Promise<number> {
  const lines = await db.bankStatementLine.findMany({
    where: { matchedEntityType: ENTITY_TYPE, matchedEntityId: blockGrantId },
    select: { id: true, importId: true, statementImport: { select: { status: true, importNumber: true } } },
  });
  const finalized = lines.find((l) => l.statementImport.status === 'FINALIZED');
  if (finalized) {
    throw new AppError(
      409,
      'RECONCILIATION_FINALIZED',
      `Mutasi di ${finalized.statementImport.importNumber} sudah dikunci, jadi pencocokan tidak bisa dibatalkan.`
    );
  }
  if (lines.length === 0) return 0;
  await db.bankStatementLine.updateMany({
    where: { id: { in: lines.map((l) => l.id) } },
    data: {
      matchStatus: 'UNMATCHED',
      matchedEntityType: null,
      matchedEntityId: null,
      matchedDocNumber: null,
      reconciledById: null,
      reconciledByName: null,
      reconciledAt: null,
    },
  });
  await refreshImportCounts(db, lines.map((l) => l.importId));
  return lines.length;
}

async function respond(req: Request, res: import('express').Response, id: string) {
  const bg = await prisma.blockGrant.findUniqueOrThrow({ where: { id }, include: blockGrantInclude });
  const matched = await getMatchedLines(prisma, [id]);
  res.json({ success: true, data: { ...serialize(bg), matchedLines: matched.get(id) ?? [] }, meta: { requestId: req.requestId } });
}

function audit(req: Request, tx: Prisma.TransactionClient, bg: BlockGrantWithBank, action: string, summary: string, before: unknown, after: unknown) {
  return recordAuditLog(
    {
      ...actor(req),
      action,
      module: MODULE,
      entityType: ENTITY_TYPE,
      entityId: bg.id,
      entityCode: bg.code,
      summary,
      beforeData: before,
      afterData: after,
    },
    tx as typeof prisma
  );
}

// -------------------------------------------------------------
// GET /block-grants/reconciliation/queue : daftar block grant di panel menu Rekonsiliasi Bank
// -------------------------------------------------------------
blockGrantReconciliationRouter.get('/reconciliation/queue', requirePermission('blockgrant:view'), async (req, res, next) => {
  try {
    const query = queueQuerySchema.parse(req.query);
    const accountFilter = query.bankAccountId ? { bankAccountId: query.bankAccountId } : {};
    const active = await prisma.blockGrant.findMany({
      where: { status: { in: [STATUS.DRAFT, ...RECONCILIATION_QUEUE_STATUSES] }, ...accountFilter },
      include: blockGrantInclude,
      orderBy: [{ receivedDate: 'asc' }, { code: 'asc' }],
    });
    const approved =
      query.scope === 'all'
        ? await prisma.blockGrant.findMany({
            where: { status: STATUS.DISETUJUI, ...accountFilter },
            include: blockGrantInclude,
            orderBy: [{ approvedAt: 'desc' }],
            take: APPROVED_HISTORY_LIMIT,
          })
        : [];
    const rows = [...active, ...approved];
    const matched = await getMatchedLines(prisma, rows.map((r) => r.id));
    const mutasi = await statementSummary(prisma, rows.map((r) => r.id));
    res.json({
      success: true,
      data: rows.map((r) => ({ ...serialize(r), matchedLines: matched.get(r.id) ?? [], mutasi: mutasi.get(r.id) })),
      meta: { total: rows.length, requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// GET /block-grants/:id/reconciliation/candidates : mutasi masuk yang bisa dicocokkan, dengan saran otomatis
// -------------------------------------------------------------
blockGrantReconciliationRouter.get('/:id/reconciliation/candidates', requirePermission('blockgrant:reconcile'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const bg = await loadBlockGrant(prisma, id);
    const lines = await prisma.bankStatementLine.findMany({
      where: {
        bankAccountId: bg.bankAccountId,
        direction: 'CREDIT',
        matchStatus: 'UNMATCHED',
        // Hanya dari rekening koran yang diunggah untuk block grant ini.
        statementImport: { status: { not: 'FINALIZED' }, blockGrants: { some: { blockGrantId: bg.id } } },
      },
      select: lineSelect,
      orderBy: { transactionDate: 'desc' },
      take: 300,
    });
    const mutasi = (await statementSummary(prisma, [bg.id])).get(bg.id)!;

    const target = toCents(bg.amount);
    const received = bg.receivedDate.getTime();
    const candidates = lines
      .map((l) => {
        const days = Math.round(Math.abs(l.transactionDate.getTime() - received) / 86_400_000);
        const suggested = toCents(l.amount) === target && days <= SUGGEST_MAX_DAYS;
        return { ...serializeLine(l), daysFromReceived: days, suggested };
      })
      .sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.daysFromReceived - b.daysFromReceived);

    res.json({
      success: true,
      data: { blockGrant: serialize(bg), candidates, mutasi, saran: SARAN_TIDAK_COCOK },
      meta: { total: candidates.length, suggested: candidates.filter((c) => c.suggested).length, requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/reconcile : cocokkan dengan mutasi, hasil Sesuai
// -------------------------------------------------------------
blockGrantReconciliationRouter.post('/:id/reconcile', requirePermission('blockgrant:reconcile'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const { lineIds } = reconcileSchema.parse(req.body);

    await prisma.$transaction(async (tx) => {
      const bg = await loadBlockGrant(tx, id);
      if (bg.status !== STATUS.MENUNGGU_REKONSILIASI && bg.status !== STATUS.BELUM_SESUAI) {
        throw new AppError(409, 'INVALID_STATUS', 'Block grant ini sudah dicocokkan. Muat ulang halaman.');
      }

      const lines = await tx.bankStatementLine.findMany({
        where: { id: { in: lineIds } },
        select: { ...lineSelect, bankAccountId: true },
      });
      if (lines.length !== lineIds.length) {
        throw new AppError(404, 'LINE_NOT_FOUND', 'Sebagian mutasi bank yang dipilih tidak ditemukan.');
      }
      for (const l of lines) {
        if (l.bankAccountId !== bg.bankAccountId) {
          throw new AppError(400, 'WRONG_BANK_ACCOUNT', `Mutasi ${l.referenceNo} bukan dari rekening penerima block grant ini.`);
        }
        if (l.direction !== 'CREDIT') {
          throw new AppError(400, 'NOT_INCOMING', `Mutasi ${l.referenceNo} bukan uang masuk.`);
        }
        if (l.statementImport.status === 'FINALIZED') {
          throw new AppError(409, 'RECONCILIATION_FINALIZED', `Mutasi ${l.referenceNo} sudah dikunci dan tidak bisa dipakai lagi.`);
        }
      }
      const linked = new Set(
        (await tx.blockGrantStatement.findMany({ where: { blockGrantId: bg.id, importId: { in: lines.map((l) => l.importId) } }, select: { importId: true } })).map((s) => s.importId)
      );
      const asing = lines.find((l) => !linked.has(l.importId));
      if (asing) {
        throw new AppError(
          400,
          'STATEMENT_NOT_LINKED',
          `Mutasi ${asing.referenceNo} bukan dari rekening koran yang diunggah untuk block grant ${bg.code}. Unggah rekening korannya dari baris block grant ini.`
        );
      }

      const total = addMoney(...lines.map((l) => l.amount));
      if (toCents(total) !== toCents(bg.amount)) {
        throw new AppError(
          400,
          'AMOUNT_MISMATCH',
          `Total mutasi yang dipilih Rp ${toNumber(total).toLocaleString('id-ID')}, sedangkan dana block grant Rp ${toNumber(bg.amount).toLocaleString('id-ID')} (${selisihText(new Prisma.Decimal(total), bg.amount)}). ${SARAN_TIDAK_COCOK}`,
          { totalLines: toNumber(total), blockGrantAmount: toNumber(bg.amount), selisih: toNumber(total) - toNumber(bg.amount) }
        );
      }

      // Klaim mutasi secara atomik supaya satu mutasi tidak dipakai dua kali.
      const now = new Date();
      const claimed = await tx.bankStatementLine.updateMany({
        where: { id: { in: lineIds }, matchStatus: 'UNMATCHED' },
        data: {
          matchStatus: 'MATCHED',
          matchedEntityType: ENTITY_TYPE,
          matchedEntityId: bg.id,
          matchedDocNumber: bg.code,
          exceptionNote: null,
          reconciledById: req.user!.userId,
          reconciledByName: req.user!.fullName,
          reconciledAt: now,
        },
      });
      if (claimed.count !== lineIds.length) {
        throw new AppError(409, 'LINE_ALREADY_MATCHED', 'Sebagian mutasi sudah dipakai untuk transaksi lain. Muat ulang daftar mutasi.');
      }
      await refreshImportCounts(tx, lines.map((l) => l.importId));

      await transition(
        tx,
        id,
        [STATUS.MENUNGGU_REKONSILIASI, STATUS.BELUM_SESUAI],
        { status: STATUS.SESUAI, reconciledById: req.user!.userId, reconciledByName: req.user!.fullName, reconciledAt: now, mismatchNote: null },
        'Status block grant sudah berubah. Muat ulang halaman.'
      );
      await resolveMismatchAlerts(tx, id);
      await audit(
        req,
        tx,
        bg,
        'BLOCK_GRANT_RECONCILED',
        `Mencocokkan block grant ${bg.code} dengan ${lines.length} mutasi bank, hasil Sesuai`,
        { status: bg.status },
        { status: STATUS.SESUAI, lines: lines.map((l) => ({ referenceNo: l.referenceNo, amount: l.amount.toFixed(2) })) }
      );
    });

    await respond(req, res, id);
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/mismatch : Belum Sesuai, menunggu konfirmasi PUSLAKEU
// -------------------------------------------------------------
blockGrantReconciliationRouter.post('/:id/mismatch', requirePermission('blockgrant:reconcile'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const { note } = noteSchema.parse(req.body);
    await prisma.$transaction(async (tx) => {
      const bg = await loadBlockGrant(tx, id);
      await transition(
        tx,
        id,
        [STATUS.MENUNGGU_REKONSILIASI, STATUS.BELUM_SESUAI],
        { status: STATUS.BELUM_SESUAI, mismatchNote: note, reconciledById: req.user!.userId, reconciledByName: req.user!.fullName, reconciledAt: new Date() },
        'Hanya block grant yang belum dicocokkan yang bisa ditandai Belum Sesuai.'
      );
      await audit(req, tx, bg, 'BLOCK_GRANT_MISMATCH', `Menandai block grant ${bg.code} Belum Sesuai, menunggu konfirmasi PUSLAKEU`, { status: bg.status }, { status: STATUS.BELUM_SESUAI, note });
      // GM PMO dan Manager Keuangan diberi tahu. Catatan baru menggantikan peringatan lama untuk block grant yang sama.
      for (const roleCode of MISMATCH_ALERT_ROLES) {
        await pushNotification(tx, {
          roleCode,
          category: MISMATCH_ALERT_CATEGORY,
          title: `Block grant ${bg.code} belum sesuai`,
          message: compactParts([
            `${bg.stage} ${bg.fiscalYear}`,
            formatIdrCompact(toNumber(bg.amount)),
            note.length > 120 ? `${note.slice(0, 117)}...` : note,
            SARAN_TIDAK_COCOK,
            `Dicatat ${shortActorName(req.user!.fullName)}`,
          ]),
          severity: 'WARNING',
          targetUrl: '/pengeluaran/block-grant',
          entityType: ENTITY_TYPE,
          entityId: bg.id,
          supersedePending: true,
        });
      }
    });
    await respond(req, res, id);
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/unreconcile : batalkan pencocokan sebelum diajukan ke GM PMO
// -------------------------------------------------------------
blockGrantReconciliationRouter.post('/:id/unreconcile', requirePermission('blockgrant:reconcile'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    await prisma.$transaction(async (tx) => {
      const bg = await loadBlockGrant(tx, id);
      await transition(
        tx,
        id,
        [STATUS.SESUAI],
        { status: STATUS.MENUNGGU_REKONSILIASI, reconciledById: null, reconciledByName: null, reconciledAt: null },
        'Pencocokan hanya bisa dibatalkan saat status Sesuai dan belum dikirim ke GM PMO.'
      );
      const released = await releaseLines(tx, id);
      await audit(req, tx, bg, 'BLOCK_GRANT_UNRECONCILED', `Membatalkan pencocokan block grant ${bg.code} (${released} mutasi dilepas)`, { status: bg.status }, { status: STATUS.MENUNGGU_REKONSILIASI });
    });
    await respond(req, res, id);
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/request-approval : Sesuai -> Menunggu Approval GM PMO
// -------------------------------------------------------------
blockGrantReconciliationRouter.post('/:id/request-approval', requirePermission('blockgrant:reconcile'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    await prisma.$transaction(async (tx) => {
      const bg = await loadBlockGrant(tx, id);
      await transition(
        tx,
        id,
        [STATUS.SESUAI],
        { status: STATUS.MENUNGGU_APPROVAL_GM, approvalRequestedAt: new Date(), returnNote: null, returnedAt: null },
        'Hanya block grant berstatus Sesuai yang bisa dikirim ke GM PMO untuk dikonfirmasi.'
      );
      await audit(req, tx, bg, 'BLOCK_GRANT_APPROVAL_REQUESTED', `Meminta konfirmasi GM PMO atas rekonsiliasi block grant ${bg.code}`, { status: bg.status }, { status: STATUS.MENUNGGU_APPROVAL_GM });
      await pushNotification(tx, {
        roleCode: 'GM_PMO',
        category: 'APPROVAL_REQUIRED',
        title: `Konfirmasi block grant ${bg.code}`,
        message: compactParts([`${bg.stage} ${bg.fiscalYear}`, formatIdrCompact(toNumber(bg.amount)), `Dikirim ${shortActorName(req.user!.fullName)}`]),
        severity: 'WARNING',
        targetUrl: '/pengeluaran/block-grant',
        entityType: ENTITY_TYPE,
        entityId: bg.id,
        supersedePending: true,
      });
    });
    await respond(req, res, id);
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/approve : GM PMO menyetujui
// -------------------------------------------------------------
blockGrantReconciliationRouter.post('/:id/approve', requirePermission('blockgrant:approve'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    emptyBodySchema.parse(req.body ?? {});
    await prisma.$transaction(async (tx) => {
      const bg = await loadBlockGrant(tx, id);
      assertNotOwnBlockGrant(bg, req.user!.userId);
      const approvedAt = new Date();
      await transition(
        tx,
        id,
        [STATUS.MENUNGGU_APPROVAL_GM],
        { status: STATUS.DISETUJUI, approvedById: req.user!.userId, approvedByName: req.user!.fullName, approvedAt },
        'Block grant ini tidak sedang menunggu konfirmasi GM PMO.'
      );
      const journalNumbers = await postBlockGrantReceipts(tx, bg, approvedAt, req.user!);
      await audit(req, tx, bg, 'BLOCK_GRANT_APPROVED', `Mengonfirmasi rekonsiliasi block grant ${bg.code}. Dana siap dialokasikan ke unit.`, { status: bg.status }, { status: STATUS.DISETUJUI, journalNumbers, journalStatus: journalNumbers.length ? 'POSTED' : 'NOT_CONFIGURED' });
      await resolveEntityNotifications(tx, ENTITY_TYPE, bg.id);
      if (bg.reconciledById) {
        await pushNotification(tx, {
          userId: bg.reconciledById,
          category: 'APPROVAL_APPROVED',
          title: `Block grant ${bg.code} dikonfirmasi`,
          message: compactParts([`${bg.stage} ${bg.fiscalYear}`, formatIdrCompact(toNumber(bg.amount)), 'Siap dialokasikan ke unit']),
          severity: 'INFO',
          targetUrl: '/pengeluaran/block-grant',
          entityType: ENTITY_TYPE,
          entityId: bg.id,
        });
      }
    });
    await respond(req, res, id);
  } catch (err) {
    next(err);
  }
});

// -------------------------------------------------------------
// POST /block-grants/:id/return : GM PMO mengembalikan dengan catatan
// -------------------------------------------------------------
blockGrantReconciliationRouter.post('/:id/return', requirePermission('blockgrant:approve'), async (req, res, next) => {
  try {
    const { id } = idParamSchema.parse(req.params);
    const { note } = noteSchema.parse(req.body);
    await prisma.$transaction(async (tx) => {
      const bg = await loadBlockGrant(tx, id);
      assertNotOwnBlockGrant(bg, req.user!.userId);
      await transition(
        tx,
        id,
        [STATUS.MENUNGGU_APPROVAL_GM],
        {
          status: STATUS.MENUNGGU_REKONSILIASI,
          returnNote: note,
          returnedAt: new Date(),
          approvalRequestedAt: null,
          reconciledById: null,
          reconciledByName: null,
          reconciledAt: null,
        },
        'Block grant ini tidak sedang menunggu konfirmasi GM PMO.'
      );
      const released = await releaseLines(tx, id);
      await audit(req, tx, bg, 'BLOCK_GRANT_RETURNED', `Mengembalikan rekonsiliasi block grant ${bg.code} ke Bendahara (${released} mutasi dilepas)`, { status: bg.status }, { status: STATUS.MENUNGGU_REKONSILIASI, note });
      await resolveEntityNotifications(tx, ENTITY_TYPE, bg.id);
      if (bg.reconciledById) {
        await pushNotification(tx, {
          userId: bg.reconciledById,
          category: 'REVISION_REQUIRED',
          title: `Block grant ${bg.code} dikembalikan`,
          message: compactParts([note.slice(0, 120), `Oleh ${shortActorName(req.user!.fullName)}`]),
          severity: 'WARNING',
          targetUrl: '/pengeluaran/block-grant',
          entityType: ENTITY_TYPE,
          entityId: bg.id,
        });
      }
    });
    await respond(req, res, id);
  } catch (err) {
    next(err);
  }
});
