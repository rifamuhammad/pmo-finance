import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { assertActiveBusinessUnit } from '../../shared/business-unit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { BANK_ACCOUNT_DOMAINS } from '../reconciliation/routes.js';

/**
 * FIN-39 Master Rekening Bank, dipakai bersama modul Pendapatan dan Pengeluaran.
 *
 * Keputusan Nafis (10 Desember 2026):
 * - Dikelola Super Admin saja (`admin:manage`); daftar lengkap untuk pemegang `admin:view`.
 * - Daftar awal tetap 2 rekening seed (BNK-MDR-01 Penerimaan, BNK-BTN-01 Pengeluaran).
 * - Rekening bisa dinonaktifkan dan diaktifkan lagi dengan alasan. Tidak ada hapus.
 * - Akun GL dipilih dari COA aktif berawalan 1101 (Kas dan Bank).
 *
 * Saldo tidak diubah lewat master; saldo bergerak dari transaksi. Rekening nonaktif tidak muncul di
 * pilihan rekening form transaksi (`GET /reconciliation/bank-accounts` hanya mengembalikan yang aktif).
 */
export const bankAccountRouter = Router();

const GL_PREFIX = '1101';

const textField = (label: string, min: number, max: number) =>
  z.string().trim().min(min, `${label} minimal ${min} karakter.`).max(max, `${label} maksimal ${max} karakter.`);

const accountFields = {
  bankName: textField('Nama bank', 3, 120),
  accountNumberMasked: textField('Nomor rekening', 5, 40).regex(/^[0-9.\-* ]+$/, 'Nomor rekening hanya angka, titik, tanda hubung, spasi, atau *.'),
  accountHolder: textField('Nama pemilik rekening', 3, 120),
  businessUnitId: z.string().trim().min(1, 'Unit pemilik rekening wajib dipilih.'),
  glAccountCode: z.string().trim().regex(/^\d{12}$/, 'Akun GL harus 12 digit kode COA.'),
  domain: z.enum(BANK_ACCOUNT_DOMAINS),
};

const createSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(3, 'Kode rekening minimal 3 karakter.')
      .max(20, 'Kode rekening maksimal 20 karakter.')
      .regex(/^[A-Za-z0-9-]+$/, 'Kode rekening hanya huruf, angka, dan tanda hubung.')
      .transform((v) => v.toUpperCase()),
    ...accountFields,
  })
  .strict();

const updateSchema = z
  .object({
    bankName: accountFields.bankName.optional(),
    accountNumberMasked: accountFields.accountNumberMasked.optional(),
    accountHolder: accountFields.accountHolder.optional(),
    businessUnitId: accountFields.businessUnitId.optional(),
    glAccountCode: accountFields.glAccountCode.optional(),
    domain: accountFields.domain.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Tidak ada data yang diubah.');

const statusSchema = z.object({ reason: z.string().trim().min(5, 'Alasan minimal 5 karakter.').max(500) }).strict();

const listQuerySchema = z
  .object({ includeInactive: z.enum(['true', 'false']).optional(), domain: z.enum(BANK_ACCOUNT_DOMAINS).optional() })
  .strict();

function hasPermission(req: Request, permission: string): boolean {
  return req.user!.permissions.includes(permission) || req.user!.permissions.includes('*');
}

async function assertGlAccount(code: string) {
  const coa = await prisma.chartOfAccount.findUnique({ where: { code } });
  if (!coa || !coa.isActive || !coa.code.startsWith(GL_PREFIX)) {
    throw new AppError(400, 'GL_ACCOUNT_INVALID', `Akun GL ${code} tidak ditemukan atau bukan akun Kas dan Bank (${GL_PREFIX}).`);
  }
  return coa;
}

/** Jumlah pemakaian rekening: pembayaran, setoran, dan import rekening koran. */
async function usageOf(ids: string[]) {
  const where = { bankAccountId: { in: ids } };
  const [payments, deposits, imports] = await Promise.all([
    prisma.payment.groupBy({ by: ['bankAccountId'], where, _count: true }),
    prisma.cashDeposit.groupBy({ by: ['bankAccountId'], where, _count: true }),
    prisma.bankStatementImport.groupBy({ by: ['bankAccountId'], where, _count: true }),
  ]);
  const count = (rows: Array<{ bankAccountId: string | null; _count: number }>, id: string) => rows.find((r) => r.bankAccountId === id)?._count ?? 0;
  return new Map(ids.map((id) => [id, { transactions: count(payments, id) + count(deposits, id), statementImports: count(imports, id) }]));
}

function serialize(a: any, glNames: Map<string, string>, usage?: { transactions: number; statementImports: number }) {
  return {
    id: a.id,
    code: a.code,
    bankName: a.bankName,
    accountNumberMasked: a.accountNumberMasked,
    accountHolder: a.accountHolder,
    domain: a.domain,
    glAccountCode: a.glAccountCode,
    glAccountName: glNames.get(a.glAccountCode) ?? null,
    businessUnitId: a.businessUnitId,
    businessUnitCode: a.businessUnit?.code ?? null,
    businessUnitName: a.businessUnit?.name ?? null,
    currentBalance: Number(a.currentBalance),
    currency: a.currency,
    isActive: a.isActive,
    createdAt: a.createdAt,
    ...(usage ? { usage } : {}),
  };
}

async function glNameMap() {
  const rows = await prisma.chartOfAccount.findMany({ where: { code: { startsWith: GL_PREFIX } }, select: { code: true, name: true } });
  return new Map(rows.map((r) => [r.code, r.name]));
}

/** Daftar rekening. Bawaan hanya yang aktif; includeInactive=true untuk halaman master (admin:view). */
bankAccountRouter.get('/', async (req, res, next) => {
  try {
    const q = listQuerySchema.parse(req.query);
    const includeInactive = q.includeInactive === 'true';
    if (includeInactive && !hasPermission(req, 'admin:view')) {
      throw new AppError(403, 'FORBIDDEN_PERMISSION', 'Daftar rekening nonaktif hanya untuk pengelola master.');
    }
    const accounts = await prisma.bankAccount.findMany({
      where: { ...(includeInactive ? {} : { isActive: true }), ...(q.domain ? { domain: q.domain } : {}) },
      include: { businessUnit: true },
      orderBy: [{ isActive: 'desc' }, { domain: 'asc' }, { code: 'asc' }],
    });
    const [names, usage] = await Promise.all([glNameMap(), includeInactive ? usageOf(accounts.map((a) => a.id)) : Promise.resolve(null)]);
    res.json({ success: true, data: accounts.map((a) => serialize(a, names, usage?.get(a.id))), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Pilihan akun GL untuk form master: COA aktif berawalan 1101. */
bankAccountRouter.get('/gl-options', requirePermission('admin:view'), async (req, res, next) => {
  try {
    const rows = await prisma.chartOfAccount.findMany({
      where: { isActive: true, code: { startsWith: GL_PREFIX } },
      select: { code: true, name: true },
      orderBy: { code: 'asc' },
    });
    res.json({ success: true, data: rows, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

bankAccountRouter.post('/', requirePermission('admin:manage'), async (req, res, next) => {
  try {
    const parsed = createSchema.parse(req.body);
    if (await prisma.bankAccount.findUnique({ where: { code: parsed.code } })) {
      throw new AppError(409, 'BANK_ACCOUNT_CODE_EXISTS', `Kode rekening ${parsed.code} sudah dipakai.`);
    }
    const dupNumber = await prisma.bankAccount.findFirst({ where: { accountNumberMasked: parsed.accountNumberMasked, bankName: parsed.bankName } });
    if (dupNumber) throw new AppError(409, 'BANK_ACCOUNT_NUMBER_EXISTS', `Rekening ${parsed.accountNumberMasked} di ${parsed.bankName} sudah terdaftar (${dupNumber.code}).`);
    await Promise.all([assertGlAccount(parsed.glAccountCode), assertActiveBusinessUnit(prisma, parsed.businessUnitId)]);

    const created = await prisma.bankAccount.create({ data: parsed, include: { businessUnit: true } });
    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'BANK_ACCOUNT_CREATED',
      module: 'ADMIN',
      entityType: 'BankAccount',
      entityId: created.id,
      entityCode: created.code,
      summary: `Menambahkan rekening ${created.code} (${created.bankName} ${created.accountNumberMasked}) untuk ${created.domain === 'PENERIMAAN' ? 'Pendapatan' : 'Pengeluaran'}`,
      afterData: parsed,
      requestId: req.requestId,
    });
    res.status(201).json({ success: true, data: serialize(created, await glNameMap()), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Kode rekening tidak bisa diubah. Peruntukan hanya bisa diubah selama rekening belum dipakai transaksi. */
bankAccountRouter.put('/:id', requirePermission('admin:manage'), async (req, res, next) => {
  try {
    const parsed = updateSchema.parse(req.body);
    const existing = await prisma.bankAccount.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError(404, 'BANK_ACCOUNT_NOT_FOUND', 'Rekening tidak ditemukan.');
    if (parsed.glAccountCode) await assertGlAccount(parsed.glAccountCode);
    if (parsed.businessUnitId && parsed.businessUnitId !== existing.businessUnitId) await assertActiveBusinessUnit(prisma, parsed.businessUnitId);
    if (parsed.domain && parsed.domain !== existing.domain) {
      const usage = (await usageOf([existing.id])).get(existing.id)!;
      if (usage.transactions + usage.statementImports > 0) {
        throw new AppError(409, 'BANK_ACCOUNT_IN_USE', 'Peruntukan rekening tidak bisa diubah karena sudah dipakai transaksi atau import rekening koran.');
      }
    }
    if (parsed.accountNumberMasked || parsed.bankName) {
      const dup = await prisma.bankAccount.findFirst({
        where: {
          id: { not: existing.id },
          accountNumberMasked: parsed.accountNumberMasked ?? existing.accountNumberMasked,
          bankName: parsed.bankName ?? existing.bankName,
        },
      });
      if (dup) throw new AppError(409, 'BANK_ACCOUNT_NUMBER_EXISTS', `Rekening ini sudah terdaftar (${dup.code}).`);
    }

    const updated = await prisma.bankAccount.update({ where: { id: existing.id }, data: parsed, include: { businessUnit: true } });
    const pick = (a: any) => ({
      bankName: a.bankName,
      accountNumberMasked: a.accountNumberMasked,
      accountHolder: a.accountHolder,
      businessUnitId: a.businessUnitId,
      glAccountCode: a.glAccountCode,
      domain: a.domain,
    });
    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'BANK_ACCOUNT_UPDATED',
      module: 'ADMIN',
      entityType: 'BankAccount',
      entityId: updated.id,
      entityCode: updated.code,
      summary: `Mengubah rekening ${updated.code}`,
      beforeData: pick(existing),
      afterData: pick(updated),
      requestId: req.requestId,
    });
    res.json({ success: true, data: serialize(updated, await glNameMap()), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

async function setActive(req: Request, res: Response, next: NextFunction, isActive: boolean) {
  try {
    const { reason } = statusSchema.parse(req.body);
    const existing = await prisma.bankAccount.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError(404, 'BANK_ACCOUNT_NOT_FOUND', 'Rekening tidak ditemukan.');
    if (existing.isActive === isActive) {
      throw new AppError(409, 'BANK_ACCOUNT_STATUS_UNCHANGED', `Rekening ${existing.code} sudah ${isActive ? 'aktif' : 'nonaktif'}.`);
    }
    if (!isActive) {
      // Jangan sampai satu peruntukan tidak punya rekening aktif sama sekali.
      const others = await prisma.bankAccount.count({ where: { domain: existing.domain, isActive: true, id: { not: existing.id } } });
      if (others === 0) {
        throw new AppError(
          409,
          'LAST_ACTIVE_BANK_ACCOUNT',
          `Rekening ${existing.code} adalah satu-satunya rekening ${existing.domain === 'PENERIMAAN' ? 'Pendapatan' : 'Pengeluaran'} yang aktif. Tambahkan atau aktifkan rekening lain dulu.`
        );
      }
    }
    const updated = await prisma.bankAccount.update({ where: { id: existing.id }, data: { isActive }, include: { businessUnit: true } });
    await recordAuditLog({
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: isActive ? 'BANK_ACCOUNT_ACTIVATED' : 'BANK_ACCOUNT_DEACTIVATED',
      module: 'ADMIN',
      entityType: 'BankAccount',
      entityId: updated.id,
      entityCode: updated.code,
      summary: `${isActive ? 'Mengaktifkan' : 'Menonaktifkan'} rekening ${updated.code}. Alasan: ${reason}`,
      beforeData: { isActive: existing.isActive },
      afterData: { isActive, reason },
      requestId: req.requestId,
    });
    res.json({ success: true, data: serialize(updated, await glNameMap()), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
}

bankAccountRouter.post('/:id/deactivate', requirePermission('admin:manage'), (req, res, next) => setActive(req, res, next, false));
bankAccountRouter.post('/:id/activate', requirePermission('admin:manage'), (req, res, next) => setActive(req, res, next, true));
