import { Router, type Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { pushNotification, resolveEntityNotifications, shortActorName, shortUnitCode, formatIdrCompact, compactParts } from '../../shared/notifications.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { registerAttachmentTarget } from '../attachments/registry.js';
import { computePtnbhRevenueTax, normalizeTaxScheme, utRemitFromAmounts } from './tax-engine.js';
import { REVENUE_APPROVER_ROLE, getDefaultRevenueCoaForUnit, getDefaultTaxSchemeForCoa } from './penerimaan-routes.js';

/**
 * FIN-71 (CR-13) City Ledger: pencatatan pemakaian layanan oleh Satker UT.
 *
 * Laporan pendapatan mewakili pendapatan Eksternal (Tamu). Pemakaian internal bisa dibayar jauh belakangan,
 * dipotong anggaran, atau tidak dibayar, jadi dicatat di ruang sendiri:
 *   1. Staf Unit mencatat pemakaian (Draft) lalu Kirim.
 *   2. Bendahara memeriksa: Catat (jadi piutang internal, dijurnal) atau Kembalikan dengan alasan.
 *   3. Bendahara menyelesaikan satu atau beberapa catatan dari Satker yang sama: Transfer (dicocokkan ke satu
 *      mutasi bank dengan nominal sama) atau Potong Anggaran (nomor dokumen). Catatan juga bisa ditandai
 *      Tidak Dibayar: tetap tercatat sebagai piutang internal dan masih bisa diselesaikan nanti.
 * Pajak dihitung dengan mesin pajak yang sama (profil pemungut INTERNAL_UT). Realisasi target menghitung catatan
 * yang sudah diselesaikan, pada tanggal penyelesaiannya.
 */
export const cityLedgerRouter = Router();

export const CL_STATUS = { DRAFT: 'DRAFT', DIKIRIM: 'DIKIRIM', TERCATAT: 'TERCATAT' } as const;
export const CL_SETTLEMENT = { BELUM: 'BELUM', TIDAK_DIBAYAR: 'TIDAK_DIBAYAR', DISELESAIKAN: 'DISELESAIKAN' } as const;
export const CL_METHODS = ['TRANSFER', 'POTONG_ANGGARAN'] as const;
export const CL_METHOD_LABEL: Record<(typeof CL_METHODS)[number], string> = { TRANSFER: 'Transfer', POTONG_ANGGARAN: 'Potong Anggaran' };
export const CITY_LEDGER_MODULE = 'CITY_LEDGER';
const BANK_LINE_ENTITY = 'InternalLedgerSettlement';

/**
 * Akun sementara (keputusan 20 Desember 2026): COA resmi PMO belum punya akun piutang internal dan akun lawan
 * Potong Anggaran. Diganti di sini kalau akuntansi memberi kode resmi.
 */
export const CL_ACCOUNTS = {
  receivable: { code: '110302039901', name: 'Piutang Internal UT (Satker) - sementara' },
  budgetCut: { code: '110302039902', name: 'R/K Potong Anggaran UT - sementara' },
} as const;

async function ensureCityLedgerAccounts(tx: any) {
  for (const a of Object.values(CL_ACCOUNTS)) {
    await tx.chartOfAccount.upsert({
      where: { code: a.code },
      update: {},
      create: { code: a.code, name: a.name, type: 'ASSET', normalBalance: 'DEBIT', parentCode: '110302030100', isControlAccount: false },
    });
  }
}

async function resolveCoa(tx: any, preferred: string, fallback: string) {
  if (await tx.chartOfAccount.findUnique({ where: { code: preferred }, select: { id: true } })) return preferred;
  return fallback;
}

const idSchema = z.string().uuid();
const money = (c: bigint) => fromCents(c);
const NOT_FOUND = () => new AppError(404, 'CITY_LEDGER_NOT_FOUND', 'Catatan City Ledger tidak ditemukan.');

function ownUnitId(req: Request): string {
  const unitId = req.user?.businessUnitId;
  if (!unitId) throw new AppError(403, 'BUSINESS_UNIT_REQUIRED', 'Akun Anda belum terikat ke unit bisnis. Hubungi admin.');
  return unitId;
}

/** Role unit hanya melihat unitnya sendiri; role lain tidak melihat Draft unit lain. */
function scopeWhere(req: Request): Record<string, unknown> {
  if (isUnitScopedRole(req.user!.roleCode)) return { businessUnitId: ownUnitId(req) };
  return { status: { not: CL_STATUS.DRAFT } };
}

async function generateDocNo(tx: any, kind: 'CL' | 'CL-PL', refDate: Date) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`city-ledger-${kind}`}))`;
  const mm = String(refDate.getMonth() + 1).padStart(2, '0');
  const yyyy = refDate.getFullYear();
  const rows: Array<{ docNumber: string }> =
    kind === 'CL'
      ? await tx.internalLedgerEntry.findMany({ select: { docNumber: true } })
      : await tx.internalLedgerSettlement.findMany({ select: { docNumber: true } });
  const maxSeq = rows.reduce((m, r) => Math.max(m, Number(r.docNumber.match(/^No\.(\d+)\//)?.[1] ?? 0)), 0);
  return `No.${String(maxSeq + 1).padStart(3, '0')}/${kind}/PMO/${mm}-${yyyy}`;
}

const entryInclude = {
  businessUnit: { select: { id: true, code: true, name: true } },
  customer: { select: { id: true, code: true, name: true } },
  productService: { select: { id: true, sku: true, name: true } },
  settlement: { select: { id: true, docNumber: true, method: true, settlementDate: true, referenceNo: true, amount: true } },
} as const;

function serialize(e: any, docCount = 0) {
  const n = (v: unknown) => Number(v ?? 0);
  return {
    id: e.id,
    docNumber: e.docNumber,
    businessUnitId: e.businessUnitId,
    businessUnit: e.businessUnit,
    customerId: e.customerId,
    customer: e.customer,
    usageDate: e.usageDate.toISOString().slice(0, 10),
    activityTitle: e.activityTitle,
    productServiceId: e.productServiceId,
    productService: e.productService,
    description: e.description,
    quantity: e.quantity,
    unitLabel: e.unitLabel,
    unitPrice: n(e.unitPrice),
    revenueAccountCode: e.revenueAccountCode,
    taxScheme: e.taxScheme,
    taxInclusive: e.taxInclusive,
    nilaiJual: n(e.nilaiJual),
    dppPpn: n(e.dppPpn),
    ppnAmount: n(e.ppnAmount),
    dppPb1: n(e.dppPb1),
    pb1Amount: n(e.pb1Amount),
    pph42Amount: n(e.pph42Amount),
    pph23Rate15Amount: n(e.pph23Rate15Amount),
    pph21Amount: n(e.pph21Amount),
    totalAmount: n(e.totalAmount),
    notes: e.notes,
    status: e.status,
    returnReason: e.returnReason,
    submittedAt: e.submittedAt,
    recordedByName: e.recordedByName,
    recordedAt: e.recordedAt,
    settlementStatus: e.settlementStatus,
    settlement: e.settlement
      ? {
          id: e.settlement.id,
          docNumber: e.settlement.docNumber,
          method: e.settlement.method,
          methodLabel: CL_METHOD_LABEL[e.settlement.method as keyof typeof CL_METHOD_LABEL] ?? e.settlement.method,
          settlementDate: e.settlement.settlementDate.toISOString().slice(0, 10),
          referenceNo: e.settlement.referenceNo,
          amount: n(e.settlement.amount),
        }
      : null,
    unpaidNote: e.unpaidNote,
    unpaidMarkedByName: e.unpaidMarkedByName,
    unpaidMarkedAt: e.unpaidMarkedAt,
    createdByName: e.createdByName,
    createdAt: e.createdAt,
    documentCount: docCount,
  };
}

async function docCounts(ids: string[]) {
  if (!ids.length) return new Map<string, number>();
  const rows = await prisma.fileAttachment.groupBy({
    by: ['entityId'],
    where: { module: CITY_LEDGER_MODULE, entityId: { in: ids } },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.entityId, r._count._all]));
}

async function loadScoped(req: Request, id: string, tx: any = prisma) {
  const e = await tx.internalLedgerEntry.findUnique({ where: { id }, include: entryInclude });
  if (!e) throw NOT_FOUND();
  if (isUnitScopedRole(req.user!.roleCode) && e.businessUnitId !== ownUnitId(req)) throw NOT_FOUND();
  if (!isUnitScopedRole(req.user!.roleCode) && e.status === CL_STATUS.DRAFT) throw NOT_FOUND();
  return e;
}

// ---------------------------------------------------------------------------
// Pilihan form: Satker UT dan layanan unit.
// ---------------------------------------------------------------------------
cityLedgerRouter.get('/options', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const unitId = isUnitScopedRole(req.user!.roleCode)
      ? ownUnitId(req)
      : z.string().uuid().optional().parse(req.query.businessUnitId || undefined);
    const [satkers, services, units] = await Promise.all([
      prisma.customer.findMany({
        where: { status: 'ACTIVE', OR: [{ taxCollectorProfile: 'INTERNAL_UT' }, { organizationType: 'INTERNAL_UT' }] },
        select: { id: true, code: true, name: true },
        orderBy: { name: 'asc' },
      }),
      unitId
        ? prisma.productService.findMany({
            where: { businessUnitId: unitId, isActive: true },
            select: { id: true, sku: true, name: true, unit: true, unitPrice: true, revenueAccountCode: true, taxScheme: true, taxInclusive: true },
            orderBy: { name: 'asc' },
          })
        : Promise.resolve([]),
      prisma.businessUnit.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } }),
    ]);
    res.json({
      success: true,
      data: {
        satkers,
        services: services.map((s) => ({ ...s, unitPrice: Number(s.unitPrice) })),
        units,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Daftar dan detail.
// ---------------------------------------------------------------------------
const listQuery = z
  .object({
    status: z.enum(['DRAFT', 'DIKIRIM', 'TERCATAT']).optional(),
    settlementStatus: z.enum(['BELUM', 'TIDAK_DIBAYAR', 'DISELESAIKAN']).optional(),
    customerId: z.string().uuid().optional(),
    businessUnitId: z.string().uuid().optional(),
    search: z.string().trim().max(80).optional(),
    dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .strip();

cityLedgerRouter.get('/', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const q = listQuery.parse(req.query);
    const where: any = { ...scopeWhere(req) };
    if (q.status) {
      if (q.status === CL_STATUS.DRAFT && !isUnitScopedRole(req.user!.roleCode)) where.id = '00000000-0000-0000-0000-000000000000';
      else where.status = q.status;
    }
    if (q.settlementStatus) where.settlementStatus = q.settlementStatus;
    if (q.customerId) where.customerId = q.customerId;
    if (q.businessUnitId && !isUnitScopedRole(req.user!.roleCode)) where.businessUnitId = q.businessUnitId;
    if (q.dateFrom || q.dateTo) {
      where.usageDate = {
        ...(q.dateFrom ? { gte: new Date(`${q.dateFrom}T00:00:00.000Z`) } : {}),
        ...(q.dateTo ? { lte: new Date(`${q.dateTo}T23:59:59.999Z`) } : {}),
      };
    }
    if (q.search) {
      where.OR = [
        { docNumber: { contains: q.search, mode: 'insensitive' } },
        { activityTitle: { contains: q.search, mode: 'insensitive' } },
        { description: { contains: q.search, mode: 'insensitive' } },
        { customer: { name: { contains: q.search, mode: 'insensitive' } } },
      ];
    }
    const rows = await prisma.internalLedgerEntry.findMany({
      where,
      include: entryInclude,
      orderBy: [{ usageDate: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
    const docs = await docCounts(rows.map((r) => r.id));
    res.json({ success: true, data: rows.map((r) => serialize(r, docs.get(r.id) ?? 0)) });
  } catch (err) {
    next(err);
  }
});

cityLedgerRouter.get('/summary', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const q = z.object({ businessUnitId: z.string().uuid().optional() }).strip().parse(req.query);
    const where: any = { status: CL_STATUS.TERCATAT };
    if (isUnitScopedRole(req.user!.roleCode)) where.businessUnitId = ownUnitId(req);
    else if (q.businessUnitId) where.businessUnitId = q.businessUnitId;
    const rows = await prisma.internalLedgerEntry.findMany({
      where,
      select: {
        customerId: true,
        customer: { select: { code: true, name: true } },
        totalAmount: true,
        usageDate: true,
        settlementStatus: true,
        settlement: { select: { method: true } },
      },
    });
    type Agg = {
      customerId: string;
      code: string;
      name: string;
      recorded: bigint;
      transfer: bigint;
      budgetCut: bigint;
      unpaid: bigint;
      balance: bigint;
      count: number;
      aging: Record<'d0_30' | 'd31_60' | 'd61_90' | 'd90', bigint>;
    };
    const today = Date.now();
    const per = new Map<string, Agg>();
    for (const r of rows) {
      let a = per.get(r.customerId);
      if (!a) {
        a = {
          customerId: r.customerId,
          code: r.customer.code,
          name: r.customer.name,
          recorded: 0n,
          transfer: 0n,
          budgetCut: 0n,
          unpaid: 0n,
          balance: 0n,
          count: 0,
          aging: { d0_30: 0n, d31_60: 0n, d61_90: 0n, d90: 0n },
        };
        per.set(r.customerId, a);
      }
      const c = toCents(r.totalAmount);
      a.recorded += c;
      a.count += 1;
      if (r.settlementStatus === CL_SETTLEMENT.DISELESAIKAN) {
        if (r.settlement?.method === 'POTONG_ANGGARAN') a.budgetCut += c;
        else a.transfer += c;
        continue;
      }
      if (r.settlementStatus === CL_SETTLEMENT.TIDAK_DIBAYAR) a.unpaid += c;
      a.balance += c;
      const days = Math.floor((today - r.usageDate.getTime()) / 86400000);
      const bucket = days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90';
      a.aging[bucket] += c;
    }
    const list = [...per.values()].sort((x, y) => (y.balance > x.balance ? 1 : y.balance < x.balance ? -1 : x.name.localeCompare(y.name)));
    const sum = (k: 'recorded' | 'transfer' | 'budgetCut' | 'unpaid' | 'balance') => list.reduce((s, a) => s + a[k], 0n);
    res.json({
      success: true,
      data: {
        satkers: list.map((a) => ({
          customerId: a.customerId,
          code: a.code,
          name: a.name,
          count: a.count,
          recorded: money(a.recorded),
          transfer: money(a.transfer),
          budgetCut: money(a.budgetCut),
          unpaid: money(a.unpaid),
          balance: money(a.balance),
          aging: Object.fromEntries(Object.entries(a.aging).map(([k, v]) => [k, money(v)])),
        })),
        totals: {
          recorded: money(sum('recorded')),
          transfer: money(sum('transfer')),
          budgetCut: money(sum('budgetCut')),
          unpaid: money(sum('unpaid')),
          balance: money(sum('balance')),
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

// Mutasi bank masuk yang belum dipakai, untuk penyelesaian Transfer.
cityLedgerRouter.get('/bank-candidates', requirePermission('revenue:finalize'), async (_req, res, next) => {
  try {
    const rows = await prisma.bankStatementLine.findMany({
      where: {
        direction: 'CREDIT',
        matchStatus: { notIn: ['MATCHED', 'EXCEPTION'] },
        bankAccount: { domain: 'PENERIMAAN' },
        statementImport: { status: { not: 'FINALIZED' } },
      },
      include: { bankAccount: { select: { code: true } } },
      orderBy: { transactionDate: 'desc' },
      take: 1000,
    });
    res.json({
      success: true,
      data: rows.map((l) => ({
        id: l.id,
        transactionDate: l.transactionDate.toISOString().slice(0, 10),
        description: l.description,
        referenceNo: l.referenceNo,
        amount: Number(l.amount),
        bankAccountCode: l.bankAccount.code,
      })),
    });
  } catch (err) {
    next(err);
  }
});

cityLedgerRouter.get('/:id', requirePermission('revenue:view'), async (req, res, next) => {
  try {
    const e = await loadScoped(req, idSchema.parse(req.params.id));
    const docs = await docCounts([e.id]);
    res.json({ success: true, data: serialize(e, docs.get(e.id) ?? 0) });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Draft: buat, ubah, hapus (Staf Unit).
// ---------------------------------------------------------------------------
const entryInput = z
  .object({
    businessUnitId: z.string().uuid().optional(),
    customerId: z.string().uuid().optional(),
    newSatkerName: z.string().trim().min(3, 'Nama Satker baru minimal 3 huruf.').max(200).optional(),
    usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal pemakaian wajib diisi.'),
    activityTitle: z.string().trim().min(3, 'Nama kegiatan minimal 3 huruf.').max(200),
    productServiceId: z.string().uuid({ message: 'Pilih layanan dari Master Tarif.' }),
    description: z.string().trim().min(2, 'Uraian minimal 2 huruf.').max(300),
    quantity: z.number().int('Jumlah harus bilangan bulat.').min(1, 'Jumlah minimal 1.'),
    unitLabel: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{1,3}$/, 'Satuan diisi 1 sampai 3 huruf, mis. PAX atau JAM.')
      .optional(),
    unitPrice: z.number().positive('Harga satuan harus lebih dari 0.'),
    notes: z.string().trim().max(500).optional().nullable(),
  })
  .strict()
  .refine((v) => Boolean(v.customerId) !== Boolean(v.newSatkerName), {
    message: 'Pilih Satker dari master, atau isi nama Satker baru.',
    path: ['customerId'],
  });

async function resolveSatker(tx: any, req: Request, input: z.infer<typeof entryInput>) {
  if (input.customerId) {
    const c = await tx.customer.findUnique({ where: { id: input.customerId } });
    if (!c || (c.taxCollectorProfile !== 'INTERNAL_UT' && c.organizationType !== 'INTERNAL_UT')) {
      throw new AppError(400, 'NOT_INTERNAL_SATKER', 'Pelanggan yang dipilih bukan Satker Internal UT.');
    }
    return c;
  }
  const name = input.newSatkerName!.replace(/\s+/g, ' ');
  const existing = await tx.customer.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
  if (existing) {
    if (existing.taxCollectorProfile !== 'INTERNAL_UT' && existing.organizationType !== 'INTERNAL_UT') {
      throw new AppError(409, 'NOT_INTERNAL_SATKER', `"${existing.name}" sudah tercatat sebagai pelanggan Eksternal.`);
    }
    return existing;
  }
  const codes: Array<{ code: string }> = await tx.customer.findMany({ select: { code: true } });
  const maxSeq = codes.reduce((m, c) => Math.max(m, Number(String(c.code).match(/(\d+)$/)?.[1] ?? 0)), 0);
  const created = await tx.customer.create({
    data: {
      code: `CUST-${String(maxSeq + 1).padStart(4, '0')}`,
      name,
      category: 'BISNIS',
      dataComplete: true,
      organizationType: 'INTERNAL_UT',
      taxCollectorProfile: 'INTERNAL_UT',
      contactPerson: name,
      email: '',
      phone: '',
      address: '-',
      isDemoData: false,
    },
  });
  await recordAuditLog(
    {
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action: 'CUSTOMER_CREATED',
      module: 'REVENUE',
      entityType: 'Customer',
      entityId: created.id,
      entityCode: created.code,
      summary: `Satker Internal UT baru ${created.code} (${created.name}) dari City Ledger`,
      requestId: req.requestId,
    },
    tx
  );
  return created;
}

async function buildEntryData(tx: any, req: Request, input: z.infer<typeof entryInput>, unitId: string) {
  const unit = await tx.businessUnit.findUnique({ where: { id: unitId } });
  if (!unit) throw new AppError(400, 'UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');
  const prod = await tx.productService.findUnique({ where: { id: input.productServiceId } });
  if (!prod || prod.businessUnitId !== unitId) {
    throw new AppError(400, 'SERVICE_NOT_IN_UNIT', 'Layanan harus dari Master Tarif unit ini.');
  }
  const satker = await resolveSatker(tx, req, input);
  const coa = prod.revenueAccountCode || getDefaultRevenueCoaForUnit(unit.code);
  const taxScheme = normalizeTaxScheme(prod.taxScheme || getDefaultTaxSchemeForCoa(coa, unit.code));
  const taxInclusive = prod.taxInclusive !== false;
  const amountCents = toCents(input.unitPrice) * BigInt(input.quantity);
  const tax = computePtnbhRevenueTax({
    amountAfterDiscount: Number(fromCents(amountCents)),
    taxScheme,
    taxInclusive,
    taxCollectorProfile: 'INTERNAL_UT',
  });
  return {
    businessUnitId: unitId,
    customerId: satker.id,
    usageDate: new Date(`${input.usageDate}T00:00:00.000Z`),
    activityTitle: input.activityTitle,
    productServiceId: prod.id,
    description: input.description,
    quantity: input.quantity,
    unitLabel: input.unitLabel ?? (String(prod.unit || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) || null),
    unitPrice: fromCents(toCents(input.unitPrice)),
    revenueAccountCode: coa,
    taxScheme,
    taxInclusive,
    taxCollectorProfile: 'INTERNAL_UT',
    nilaiJual: String(tax.nilaiJual),
    dppPb1: String(tax.dppPb1),
    dppPpn: String(tax.dppPpn),
    dppPph: String(tax.dppPph),
    ppnAmount: String(tax.ppnAmount),
    pph42Amount: String(tax.pph42Amount),
    pph23Rate15Amount: String(tax.pph23Rate15Amount),
    pph21Amount: String(tax.pph21Amount),
    pb1Amount: String(tax.pb1Amount),
    totalAmount: String(tax.netReceivableAmount),
    notes: input.notes || null,
  };
}

function audit(req: Request, tx: any, action: string, e: { id: string; docNumber: string }, summary: string, extra?: Record<string, unknown>) {
  return recordAuditLog(
    {
      actorId: req.user!.userId,
      actorName: req.user!.fullName,
      actorRole: req.user!.roleCode,
      action,
      module: 'REVENUE',
      entityType: 'InternalLedgerEntry',
      entityId: e.id,
      entityCode: e.docNumber,
      summary,
      afterData: extra,
      requestId: req.requestId,
    },
    tx
  );
}

cityLedgerRouter.post('/', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const input = entryInput.parse(req.body);
    const unitId = isUnitScopedRole(req.user!.roleCode) ? ownUnitId(req) : input.businessUnitId;
    if (!unitId) throw new AppError(400, 'UNIT_REQUIRED', 'Pilih unit bisnis.');
    const created = await prisma.$transaction(async (tx) => {
      const data = await buildEntryData(tx, req, input, unitId);
      const docNumber = await generateDocNo(tx, 'CL', data.usageDate);
      const e = await tx.internalLedgerEntry.create({
        data: { ...data, docNumber, createdById: req.user!.userId, createdByName: req.user!.fullName },
        include: entryInclude,
      });
      await audit(req, tx, 'CITY_LEDGER_CREATED', e, `Catatan City Ledger ${e.docNumber} dibuat (Draft)`);
      return e;
    });
    res.status(201).json({ success: true, data: serialize(created) });
  } catch (err) {
    next(err);
  }
});

cityLedgerRouter.put('/:id', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const input = entryInput.parse(req.body);
    const updated = await prisma.$transaction(async (tx) => {
      const before = await loadScoped(req, id, tx);
      if (before.status !== CL_STATUS.DRAFT) throw new AppError(409, 'NOT_EDITABLE', `${before.docNumber} sudah dikirim dan tidak bisa diubah.`);
      const data = await buildEntryData(tx, req, input, before.businessUnitId);
      const e = await tx.internalLedgerEntry.update({ where: { id }, data, include: entryInclude });
      await audit(req, tx, 'CITY_LEDGER_UPDATED', e, `Catatan City Ledger ${e.docNumber} diubah`);
      return e;
    });
    const docs = await docCounts([updated.id]);
    res.json({ success: true, data: serialize(updated, docs.get(updated.id) ?? 0) });
  } catch (err) {
    next(err);
  }
});

cityLedgerRouter.delete('/:id', requirePermission('revenue:create'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    await prisma.$transaction(async (tx) => {
      const before = await loadScoped(req, id, tx);
      if (before.status !== CL_STATUS.DRAFT) throw new AppError(409, 'NOT_DELETABLE', `${before.docNumber} sudah dikirim dan tidak bisa dihapus.`);
      await tx.fileAttachment.deleteMany({ where: { module: CITY_LEDGER_MODULE, entityId: id } });
      await tx.internalLedgerEntry.delete({ where: { id } });
      await audit(req, tx, 'CITY_LEDGER_DELETED', before, `Draft City Ledger ${before.docNumber} dihapus`);
    });
    res.json({ success: true, data: { id } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Kirim (Staf Unit), Catat / Kembalikan (Bendahara).
// ---------------------------------------------------------------------------
cityLedgerRouter.post('/:id/submit', requirePermission('revenue:submit'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const e = await prisma.$transaction(async (tx) => {
      const before = await loadScoped(req, id, tx);
      if (before.status !== CL_STATUS.DRAFT) throw new AppError(409, 'NOT_DRAFT', `${before.docNumber} sudah dikirim.`);
      const changed = await tx.internalLedgerEntry.updateMany({
        where: { id, status: CL_STATUS.DRAFT },
        data: { status: CL_STATUS.DIKIRIM, submittedAt: new Date(), returnReason: null },
      });
      if (changed.count !== 1) throw new AppError(409, 'NOT_DRAFT', `${before.docNumber} sudah dikirim.`);
      const after = await tx.internalLedgerEntry.findUniqueOrThrow({ where: { id }, include: entryInclude });
      await pushNotification(tx, {
        roleCode: REVENUE_APPROVER_ROLE,
        category: 'APPROVAL_REQUIRED',
        title: `City Ledger ${after.docNumber}`,
        message: compactParts([
          `Dikirim ${shortActorName(req.user!.fullName)}`,
          shortUnitCode(after.businessUnit?.code),
          after.customer.name,
          formatIdrCompact(after.totalAmount),
        ]),
        severity: 'INFO',
        targetUrl: `/penerimaan/city-ledger?no=${encodeURIComponent(after.docNumber)}`,
        entityType: 'InternalLedgerEntry',
        entityId: after.id,
        supersedePending: true,
      });
      await audit(req, tx, 'CITY_LEDGER_SUBMITTED', after, `Catatan City Ledger ${after.docNumber} dikirim ke Bendahara`);
      return after;
    });
    res.json({ success: true, data: serialize(e) });
  } catch (err) {
    next(err);
  }
});

/** Jurnal saat dicatat: Piutang Internal UT di debit, pendapatan dan pajak yang disetor UT di kredit. */
async function postRecordJournal(tx: any, e: any, actor: { userId: string; fullName: string }) {
  await ensureCityLedgerAccounts(tx);
  const unitCode = e.businessUnit?.code || 'PMO';
  const revenueCoa = await resolveCoa(tx, e.revenueAccountCode || getDefaultRevenueCoaForUnit(unitCode), '420301090100');
  const ppnCoa = await resolveCoa(tx, '210202010100', '2-1210');
  const pb1Coa = await resolveCoa(tx, '210203010100', '210202010100');
  const pphCoa = await resolveCoa(tx, '210201010500', '2-1220');
  const n = (v: unknown) => Number(v ?? 0);
  const remit = utRemitFromAmounts({
    taxScheme: e.taxScheme,
    taxCollectorProfile: 'INTERNAL_UT',
    ppnAmount: n(e.ppnAmount),
    pph42Amount: n(e.pph42Amount),
    pph23Rate15Amount: n(e.pph23Rate15Amount),
    pph21Amount: n(e.pph21Amount),
    pb1Amount: n(e.pb1Amount),
  });
  const totalCents = toCents(e.totalAmount);
  const ppnCents = toCents(remit.utRemitPpn);
  const pb1Cents = toCents(remit.utRemitPb1);
  const pphCents = toCents(remit.utRemitPph42 + remit.utRemitPph23Rate15 + remit.utRemitPph21);
  const revenueCents = totalCents - ppnCents - pb1Cents - pphCents;
  const who = `${e.docNumber} (${e.customer?.name || 'Satker UT'})`;
  const lines: Array<{ accountCode: string; description: string; debit: string; credit: string }> = [
    { accountCode: CL_ACCOUNTS.receivable.code, description: `Piutang Internal UT ${who}`, debit: money(totalCents), credit: '0.00' },
  ];
  if (revenueCents > 0n) lines.push({ accountCode: revenueCoa, description: `Pendapatan ${unitCode} Internal UT ${who} - ${e.activityTitle}`, debit: '0.00', credit: money(revenueCents) });
  if (ppnCents > 0n) lines.push({ accountCode: ppnCoa, description: `PPN Keluaran 12% (DPP 11/12) atas ${e.docNumber}`, debit: '0.00', credit: money(ppnCents) });
  if (pb1Cents > 0n) lines.push({ accountCode: pb1Coa, description: `Utang Pajak Daerah PB1 10% atas ${e.docNumber}`, debit: '0.00', credit: money(pb1Cents) });
  if (pphCents > 0n) lines.push({ accountCode: pphCoa, description: `Utang PPh Penerimaan atas ${e.docNumber}`, debit: '0.00', credit: money(pphCents) });
  return createOrGetBalancedJournal(
    {
      entryDate: new Date(e.usageDate),
      businessUnitId: e.businessUnitId,
      sourceType: 'INTERNAL_LEDGER',
      sourceId: e.id,
      sourceDocNumber: e.docNumber,
      idempotencyKey: `JRN_CITY_LEDGER_${e.id}`,
      description: `City Ledger ${who} - ${e.activityTitle}`,
      createdById: actor.userId,
      createdByName: actor.fullName,
      lines,
    },
    tx
  );
}

cityLedgerRouter.post('/:id/record', requirePermission('revenue:finalize'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const e = await prisma.$transaction(async (tx) => {
      const before = await loadScoped(req, id, tx);
      if (before.status !== CL_STATUS.DIKIRIM) throw new AppError(409, 'NOT_SUBMITTED', `${before.docNumber} belum dikirim atau sudah dicatat.`);
      const changed = await tx.internalLedgerEntry.updateMany({
        where: { id, status: CL_STATUS.DIKIRIM },
        data: { status: CL_STATUS.TERCATAT, recordedById: req.user!.userId, recordedByName: req.user!.fullName, recordedAt: new Date() },
      });
      if (changed.count !== 1) throw new AppError(409, 'NOT_SUBMITTED', `${before.docNumber} sudah diproses.`);
      const journal = await postRecordJournal(tx, before, req.user!);
      const after = await tx.internalLedgerEntry.update({ where: { id }, data: { journalEntryId: journal?.id ?? null }, include: entryInclude });
      await resolveEntityNotifications(tx, 'InternalLedgerEntry', id);
      await audit(req, tx, 'CITY_LEDGER_RECORDED', after, `Catatan City Ledger ${after.docNumber} dicatat sebagai piutang internal`);
      return after;
    });
    res.json({ success: true, data: serialize(e) });
  } catch (err) {
    next(err);
  }
});

cityLedgerRouter.post('/:id/return', requirePermission('revenue:finalize'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const { reason } = z.object({ reason: z.string().trim().min(5, 'Alasan dikembalikan minimal 5 huruf.').max(500) }).strict().parse(req.body);
    const e = await prisma.$transaction(async (tx) => {
      const before = await loadScoped(req, id, tx);
      if (before.status !== CL_STATUS.DIKIRIM) throw new AppError(409, 'NOT_SUBMITTED', `${before.docNumber} tidak sedang menunggu Bendahara.`);
      const after = await tx.internalLedgerEntry.update({
        where: { id },
        data: { status: CL_STATUS.DRAFT, returnReason: reason, submittedAt: null },
        include: entryInclude,
      });
      await resolveEntityNotifications(tx, 'InternalLedgerEntry', id);
      await pushNotification(tx, {
        userId: before.createdById,
        category: 'REVISION_REQUIRED',
        title: `City Ledger ${after.docNumber} dikembalikan`,
        message: compactParts([`Oleh ${shortActorName(req.user!.fullName)}`, reason]),
        severity: 'WARNING',
        targetUrl: `/penerimaan/city-ledger?no=${encodeURIComponent(after.docNumber)}`,
        entityType: 'InternalLedgerEntry',
        entityId: after.id,
      });
      await audit(req, tx, 'CITY_LEDGER_RETURNED', after, `Catatan City Ledger ${after.docNumber} dikembalikan: ${reason}`);
      return after;
    });
    res.json({ success: true, data: serialize(e) });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Tidak Dibayar dan Penyelesaian (Bendahara).
// ---------------------------------------------------------------------------
cityLedgerRouter.post('/:id/unpaid', requirePermission('revenue:finalize'), async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const { note } = z.object({ note: z.string().trim().min(5, 'Keterangan Tidak Dibayar minimal 5 huruf.').max(500) }).strict().parse(req.body);
    const e = await prisma.$transaction(async (tx) => {
      const before = await loadScoped(req, id, tx);
      if (before.status !== CL_STATUS.TERCATAT || before.settlementStatus !== CL_SETTLEMENT.BELUM) {
        throw new AppError(409, 'NOT_OPEN', `${before.docNumber} tidak bisa ditandai Tidak Dibayar.`);
      }
      const after = await tx.internalLedgerEntry.update({
        where: { id },
        data: { settlementStatus: CL_SETTLEMENT.TIDAK_DIBAYAR, unpaidNote: note, unpaidMarkedByName: req.user!.fullName, unpaidMarkedAt: new Date() },
        include: entryInclude,
      });
      await audit(req, tx, 'CITY_LEDGER_UNPAID', after, `${after.docNumber} ditandai Tidak Dibayar (tetap piutang internal): ${note}`);
      return after;
    });
    res.json({ success: true, data: serialize(e) });
  } catch (err) {
    next(err);
  }
});

const settlementInput = z
  .object({
    entryIds: z.array(z.string().uuid()).min(1, 'Pilih minimal satu catatan.').max(200),
    method: z.enum(CL_METHODS),
    settlementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal penyelesaian wajib diisi.'),
    bankStatementLineId: z.string().uuid().optional(),
    referenceNo: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

cityLedgerRouter.post('/settlements', requirePermission('revenue:finalize'), async (req, res, next) => {
  try {
    const input = settlementInput.parse(req.body);
    const ids = [...new Set(input.entryIds)];
    if (input.method === 'TRANSFER' && !input.bankStatementLineId) {
      throw new AppError(400, 'BANK_LINE_REQUIRED', 'Pilih mutasi bank untuk penyelesaian Transfer.');
    }
    if (input.method === 'POTONG_ANGGARAN' && (input.referenceNo ?? '').length < 3) {
      throw new AppError(400, 'REFERENCE_REQUIRED', 'Isi nomor dokumen Potong Anggaran (SPM / nota dinas), minimal 3 karakter.');
    }
    const result = await prisma.$transaction(async (tx) => {
      const entries = await tx.internalLedgerEntry.findMany({ where: { id: { in: ids } }, include: entryInclude });
      if (entries.length !== ids.length) throw NOT_FOUND();
      const customers = new Set(entries.map((e) => e.customerId));
      if (customers.size !== 1) throw new AppError(400, 'MIXED_SATKER', 'Satu penyelesaian hanya untuk catatan dari Satker yang sama.');
      const blocked = entries.find((e) => e.status !== CL_STATUS.TERCATAT || e.settlementStatus === CL_SETTLEMENT.DISELESAIKAN);
      if (blocked) throw new AppError(409, 'NOT_SETTLEABLE', `${blocked.docNumber} belum dicatat Bendahara atau sudah diselesaikan.`);
      const totalCents = entries.reduce((s, e) => s + toCents(e.totalAmount), 0n);
      const todayJkt = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
      if (input.settlementDate > todayJkt) throw new AppError(400, 'SETTLEMENT_DATE_FUTURE', 'Tanggal penyelesaian tidak boleh melewati hari ini.');
      const lastUsage = entries.reduce((m, e) => (e.usageDate.toISOString().slice(0, 10) > m ? e.usageDate.toISOString().slice(0, 10) : m), '');
      if (input.settlementDate < lastUsage) {
        throw new AppError(400, 'SETTLEMENT_BEFORE_USAGE', `Tanggal penyelesaian tidak boleh sebelum tanggal pemakaian (${lastUsage}).`);
      }

      let bankLine: any = null;
      if (input.method === 'TRANSFER') {
        bankLine = await tx.bankStatementLine.findUnique({ where: { id: input.bankStatementLineId! }, include: { bankAccount: true } });
        if (!bankLine || bankLine.direction !== 'CREDIT' || bankLine.bankAccount.domain !== 'PENERIMAAN') {
          throw new AppError(400, 'BANK_LINE_INVALID', 'Mutasi bank tidak ditemukan atau bukan mutasi masuk rekening penerimaan.');
        }
        if (toCents(bankLine.amount) !== totalCents) {
          throw new AppError(
            409,
            'AMOUNT_MISMATCH',
            `Nominal mutasi ${money(toCents(bankLine.amount))} berbeda dengan total catatan terpilih ${money(totalCents)}. Pilih catatan yang jumlahnya sama dengan mutasi.`
          );
        }
      }

      const settlementDate = new Date(`${input.settlementDate}T00:00:00.000Z`);
      const docNumber = await generateDocNo(tx, 'CL-PL', settlementDate);
      const settlement = await tx.internalLedgerSettlement.create({
        data: {
          docNumber,
          customerId: entries[0].customerId,
          method: input.method,
          settlementDate,
          amount: money(totalCents),
          bankStatementLineId: bankLine?.id ?? null,
          referenceNo: input.method === 'TRANSFER' ? bankLine.referenceNo : input.referenceNo,
          notes: input.notes || null,
          createdById: req.user!.userId,
          createdByName: req.user!.fullName,
        },
      });

      if (bankLine) {
        const matched = await tx.bankStatementLine.updateMany({
          where: { id: bankLine.id, matchStatus: { notIn: ['MATCHED', 'EXCEPTION'] } },
          data: {
            matchStatus: 'MATCHED',
            matchedEntityType: BANK_LINE_ENTITY,
            matchedEntityId: settlement.id,
            matchedDocNumber: docNumber,
            reconciledById: req.user!.userId,
            reconciledByName: req.user!.fullName,
            reconciledAt: new Date(),
          },
        });
        if (matched.count !== 1) throw new AppError(409, 'BANK_LINE_USED', 'Mutasi bank ini sudah dipakai transaksi lain.');
      }

      const changed = await tx.internalLedgerEntry.updateMany({
        where: { id: { in: ids }, status: CL_STATUS.TERCATAT, settlementStatus: { not: CL_SETTLEMENT.DISELESAIKAN } },
        data: { settlementStatus: CL_SETTLEMENT.DISELESAIKAN, settlementId: settlement.id },
      });
      if (changed.count !== ids.length) throw new AppError(409, 'NOT_SETTLEABLE', 'Sebagian catatan sudah diproses. Muat ulang lalu coba lagi.');

      await ensureCityLedgerAccounts(tx);
      const debitCoa =
        input.method === 'TRANSFER'
          ? await resolveCoa(tx, bankLine.bankAccount.glAccountCode || '110102010100', '110102010100')
          : CL_ACCOUNTS.budgetCut.code;
      const satker = entries[0].customer.name;
      const journal = await createOrGetBalancedJournal(
        {
          entryDate: settlementDate,
          businessUnitId: entries[0].businessUnitId,
          sourceType: 'INTERNAL_LEDGER_SETTLEMENT',
          sourceId: settlement.id,
          sourceDocNumber: docNumber,
          idempotencyKey: `JRN_CITY_LEDGER_SETTLE_${settlement.id}`,
          description: `Penyelesaian City Ledger ${docNumber} (${satker}) lewat ${CL_METHOD_LABEL[input.method]}`,
          createdById: req.user!.userId,
          createdByName: req.user!.fullName,
          lines: [
            {
              accountCode: debitCoa,
              description: `${CL_METHOD_LABEL[input.method]} ${satker}${settlement.referenceNo ? ` (${settlement.referenceNo})` : ''}`,
              debit: money(totalCents),
              credit: '0.00',
            },
            {
              accountCode: CL_ACCOUNTS.receivable.code,
              description: `Pelunasan piutang internal ${entries.map((e) => e.docNumber).join(', ')}`.slice(0, 250),
              debit: '0.00',
              credit: money(totalCents),
            },
          ],
        },
        tx
      );
      await tx.internalLedgerSettlement.update({ where: { id: settlement.id }, data: { journalEntryId: journal?.id ?? null } });
      for (const e of entries) {
        await audit(req, tx, 'CITY_LEDGER_SETTLED', e, `${e.docNumber} diselesaikan lewat ${CL_METHOD_LABEL[input.method]} (${docNumber})`);
      }
      return { settlement, entryIds: ids };
    });
    res.status(201).json({
      success: true,
      data: {
        id: result.settlement.id,
        docNumber: result.settlement.docNumber,
        method: result.settlement.method,
        amount: Number(result.settlement.amount),
        entryIds: result.entryIds,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Dokumen dasar (memo, SPK, nota dinas) per catatan.
registerAttachmentTarget({
  module: CITY_LEDGER_MODULE,
  label: 'Pendapatan: Dokumen City Ledger',
  documentTypes: ['SUPPORTING_DOC'],
  uploadPermission: 'revenue:view',
  viewPermission: 'revenue:view',
  loadOwner: async (id) => {
    const e = await prisma.internalLedgerEntry.findUnique({ where: { id }, select: { businessUnitId: true, docNumber: true } });
    return e ? { businessUnitId: e.businessUnitId, docNumber: e.docNumber } : null;
  },
  canModify: async ({ roleCode, entityId }) => {
    const e = await prisma.internalLedgerEntry.findUnique({ where: { id: entityId }, select: { status: true, settlementStatus: true } });
    if (!e) return 'Catatan tidak ditemukan.';
    if (roleCode === 'STAFF_UNIT') return e.status === CL_STATUS.DRAFT ? null : 'Dokumen hanya bisa diubah Staf Unit selama catatan masih Draft.';
    if (roleCode === REVENUE_APPROVER_ROLE) return e.settlementStatus === CL_SETTLEMENT.DISELESAIKAN ? 'Catatan sudah diselesaikan; dokumen terkunci.' : null;
    return 'Hanya Staf Unit dan Bendahara yang mengelola dokumen City Ledger.';
  },
});

/**
 * Realisasi Internal UT dari City Ledger: catatan yang sudah diselesaikan (Transfer / Potong Anggaran),
 * dihitung pada tanggal penyelesaian. Dipakai laporan periodik dan pencapaian target.
 */
export async function settledCityLedgerForRange(from: Date, to: Date, unitId?: string) {
  return prisma.internalLedgerEntry.findMany({
    where: {
      status: CL_STATUS.TERCATAT,
      settlementStatus: CL_SETTLEMENT.DISELESAIKAN,
      settlement: { settlementDate: { gte: from, lt: to } },
      ...(unitId ? { businessUnitId: unitId } : {}),
    },
    select: {
      id: true,
      totalAmount: true,
      businessUnitId: true,
      businessUnit: { select: { code: true, name: true } },
      revenueAccountCode: true,
      description: true,
      productService: { select: { sku: true, name: true } },
      settlement: { select: { method: true, settlementDate: true } },
    },
  });
}
