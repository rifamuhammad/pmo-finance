import { settledCityLedgerForRange } from './city-ledger.js';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { fromCents, toCents } from '../../shared/decimal.js';
import { requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { REVENUE_TYPES } from './daily-revenue.js';
import { buildPeriodicReport, resolvePeriodRange } from './revenue-report.js';
import { loadRevenueUnits } from './revenue-target.js';
import { READY_FOR_TREASURER_WHERE } from './review-visibility.js';
import { computeThreeWay } from '../reconciliation/three-way.js';
import { RECEIVABLE_INVOICE_WHERE } from './receivables.js';

/**
 * Dashboard Penerimaan (Ringkasan Pendapatan) untuk GM PMO, Bendahara, Manajer Keuangan, dan Manajer Unit.
 *
 * - Akses `revenuereport:view` (sama dengan Laporan FIN-36). Manajer Unit otomatis hanya unitnya sendiri.
 * - Realisasi hanya pendapatan Final, dihitung lewat buildPeriodicReport supaya angkanya sama dengan laporan.
 * - Target hanya untuk pemegang `revenuetarget:view`.
 * - Ringkasan piutang (total, umur, per unit) untuk semua pemegang akses dashboard, karena invoice dan sisa
 *   tagihannya sudah terlihat di menu Invoice. Daftar penagihan per invoice hanya untuk `receivable:view` (FIN-35).
 */
export const revenueDashboardRouter = Router();

const DAY_MS = 86_400_000;
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
const OPEN_INVOICE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE', 'SENT'];
const BELOW_TARGET_PCT = 60;

const querySchema = z
  .object({
    period: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']).default('MONTHLY'),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((v) => v >= '2020-01-01' && v <= '2035-12-31')
      .optional(),
    businessUnitId: z.string().trim().min(1).max(64).optional(),
    revenueType: z.enum(REVENUE_TYPES).optional(),
  })
  .strict();

const todayJakarta = () => new Date(Date.now() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
const jakartaDayStart = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - JAKARTA_OFFSET_MS);
const has = (req: Request, perm: string) => req.user!.permissions.includes(perm) || req.user!.permissions.includes('*');
const money = (c: bigint) => fromCents(c);

type Aging = 'NOT_DUE' | 'D1_30' | 'D31_60' | 'D61_90' | 'D90_PLUS';
const AGING_ORDER: Aging[] = ['NOT_DUE', 'D1_30', 'D31_60', 'D61_90', 'D90_PLUS'];
function agingOf(daysOverdue: number): Aging {
  if (daysOverdue <= 0) return 'NOT_DUE';
  if (daysOverdue <= 30) return 'D1_30';
  if (daysOverdue <= 60) return 'D31_60';
  if (daysOverdue <= 90) return 'D61_90';
  return 'D90_PLUS';
}

const normLabel = (v: string | null | undefined) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Target vs realisasi per layanan untuk periode dashboard: Unit > Akun COA > Layanan.
 * Target dari rincian upload RAB (RevenueTargetDetail), dijumlah untuk bulan-bulan dalam periode.
 * Realisasi = pendapatan Final (Langsung, Eksternal dan Internal UT) di periode, dikelompokkan per Akun COA pendapatannya.
 * Realisasi per layanan memakai layanan yang dipilih di Buku Harian. Catatan lama (rincian teks bebas) dicocokkan dari
 * nama atau kode layanan di master. Yang tidak cocok tampil sebagai "Belum terpetakan ke layanan" di akunnya.
 */
async function buildServiceTargets(range: { from: string; to: string }, unitId: string | undefined, units: Array<{ id: string; code: string; name: string }>) {
  const year = Number(range.from.slice(0, 4));
  const fromMonth = Number(range.from.slice(5, 7));
  const toMonth = Number(range.to.slice(0, 4)) === year ? Number(range.to.slice(5, 7)) : 12;
  const unitWhere = unitId ? { businessUnitId: unitId } : {};
  const [details, payments, services] = await Promise.all([
    prisma.revenueTargetDetail.findMany({ where: { year, ...unitWhere } }),
    prisma.payment.findMany({
      where: {
        receiptType: 'LANGSUNG',
        status: { not: 'VOID' },
        approvalStatus: 'APPROVED',
        revenueType: { not: null },
        paymentDate: { gte: jakartaDayStart(range.from), lt: new Date(jakartaDayStart(range.to).getTime() + DAY_MS) },
        ...unitWhere,
      },
      select: {
        grossAmount: true,
        businessUnitId: true,
        rincianLabel: true,
        revenueAccountCode: true,
        productService: { select: { sku: true, name: true } },
        customerInvoice: { select: { revenueAccountCode: true } },
      },
    }),
    prisma.productService.findMany({ where: unitWhere, select: { sku: true, name: true, businessUnitId: true, revenueAccountCode: true } }),
  ]);
  const settled = await settledCityLedgerForRange(jakartaDayStart(range.from), new Date(jakartaDayStart(range.to).getTime() + DAY_MS), unitId);
  const accountCodes = new Set<string>([...details.map((d) => d.accountCode), ...payments.map((p) => p.revenueAccountCode || p.customerInvoice?.revenueAccountCode || ''), ...settled.map((e) => e.revenueAccountCode)].filter(Boolean));
  const coa = await prisma.chartOfAccount.findMany({ where: { code: { in: [...accountCodes] } }, select: { code: true, name: true } });
  const coaName = new Map(coa.map((c) => [c.code, c.name]));

  type Svc = { sku: string; name: string; target: bigint; realization: bigint; count: number };
  type Acc = { code: string; name: string; target: bigint; realization: bigint; services: Map<string, Svc>; unmapped: bigint; unmappedCount: number };
  type Unit = { unitId: string; unitCode: string; unitName: string; target: bigint; realization: bigint; accounts: Map<string, Acc> };
  const tree = new Map<string, Unit>();
  const unitOf = (id: string) => {
    let u = tree.get(id);
    if (!u) {
      const m = units.find((x) => x.id === id);
      u = { unitId: id, unitCode: m?.code ?? '-', unitName: m?.name ?? '-', target: 0n, realization: 0n, accounts: new Map() };
      tree.set(id, u);
    }
    return u;
  };
  const accOf = (u: Unit, code: string, name?: string) => {
    let a = u.accounts.get(code);
    if (!a) {
      a = { code, name: name || coaName.get(code) || (code ? '' : 'Tanpa Akun COA'), target: 0n, realization: 0n, services: new Map(), unmapped: 0n, unmappedCount: 0 };
      u.accounts.set(code, a);
    }
    return a;
  };
  const svcOf = (a: Acc, sku: string, name: string) => {
    let s = a.services.get(sku);
    if (!s) a.services.set(sku, (s = { sku, name, target: 0n, realization: 0n, count: 0 }));
    return s;
  };

  for (const d of details) {
    const months = Array.isArray(d.monthlyAmounts) ? (d.monthlyAmounts as unknown[]) : [];
    let cents = 0n;
    for (let m = fromMonth; m <= toMonth; m++) cents += toCents(Number(months[m - 1]) || 0);
    const u = unitOf(d.businessUnitId);
    const a = accOf(u, d.accountCode, d.accountName);
    const s = svcOf(a, d.serviceSku, d.serviceName);
    s.target += cents;
    a.target += cents;
    u.target += cents;
  }

  const svcByLabel = new Map<string, { sku: string; name: string; coa: string }>();
  for (const s of services) {
    svcByLabel.set(`${s.businessUnitId}|${normLabel(s.name)}`, { sku: s.sku, name: s.name, coa: s.revenueAccountCode });
    svcByLabel.set(`${s.businessUnitId}|${normLabel(s.sku)}`, { sku: s.sku, name: s.name, coa: s.revenueAccountCode });
  }
  // FIN-71: City Ledger Internal UT yang sudah diselesaikan ikut realisasi (layanan dan COA dari catatannya).
  for (const e of settled) {
    const cents = toCents(e.totalAmount);
    const u = unitOf(e.businessUnitId);
    const a = accOf(u, e.revenueAccountCode);
    u.realization += cents;
    a.realization += cents;
    if (e.productService) {
      const s = svcOf(a, e.productService.sku, e.productService.name);
      s.realization += cents;
      s.count += 1;
    } else {
      a.unmapped += cents;
      a.unmappedCount += 1;
    }
  }
  for (const p of payments) {
    if (!p.businessUnitId) continue;
    const cents = toCents(p.grossAmount);
    const code = p.revenueAccountCode || p.customerInvoice?.revenueAccountCode || '';
    const u = unitOf(p.businessUnitId);
    const a = accOf(u, code);
    u.realization += cents;
    a.realization += cents;
    // Layanan yang dipilih di Buku Harian dipakai langsung. Catatan lama dicocokkan dari teks rinciannya.
    if (p.productService) {
      const s = svcOf(a, p.productService.sku, p.productService.name);
      s.realization += cents;
      s.count += 1;
      continue;
    }
    const hit = svcByLabel.get(`${p.businessUnitId}|${normLabel(p.rincianLabel)}`);
    if (hit && hit.coa === code) {
      const s = svcOf(a, hit.sku, hit.name);
      s.realization += cents;
      s.count += 1;
    } else {
      a.unmapped += cents;
      a.unmappedCount += 1;
    }
  }

  const pct = (r: bigint, t: bigint) => (t > 0n ? Math.round(Number((r * 10000n) / t)) / 100 : null);
  const order = (code: string) => { const i = units.findIndex((u) => u.code === code); return i === -1 ? 99 : i; };
  const unitsOut = [...tree.values()]
    .sort((a, b) => order(a.unitCode) - order(b.unitCode))
    .map((u) => ({
      unitId: u.unitId,
      unitCode: u.unitCode,
      unitName: u.unitName,
      target: money(u.target),
      realization: money(u.realization),
      achievement: pct(u.realization, u.target),
      accounts: [...u.accounts.values()]
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((a) => ({
          code: a.code,
          name: a.name,
          target: money(a.target),
          realization: money(a.realization),
          achievement: pct(a.realization, a.target),
          unmapped: money(a.unmapped),
          unmappedCount: a.unmappedCount,
          services: [...a.services.values()]
            .sort((x, y) => (y.target > x.target ? 1 : y.target < x.target ? -1 : x.sku.localeCompare(y.sku)))
            .map((s) => ({ sku: s.sku, name: s.name, target: money(s.target), realization: money(s.realization), count: s.count, achievement: pct(s.realization, s.target) })),
        })),
    }));
  const tTarget = [...tree.values()].reduce((s, u) => s + u.target, 0n);
  const tReal = [...tree.values()].reduce((s, u) => s + u.realization, 0n);
  return {
    year,
    months: [fromMonth, toMonth],
    hasDetails: details.length > 0,
    totals: { target: money(tTarget), realization: money(tReal), achievement: pct(tReal, tTarget) },
    units: unitsOut,
  };
}

export async function buildRevenueDashboard(req: Request, q: z.infer<typeof querySchema>) {
  const anchor = q.date ?? todayJakarta();
  const unitScoped = isUnitScopedRole(req.user!.roleCode);
  const report = await buildPeriodicReport(req, { period: q.period, date: anchor, businessUnitId: q.businessUnitId, revenueType: q.revenueType });
  const unitId = report.filters.businessUnitId ?? undefined;
  const unitWhere = unitId ? { businessUnitId: unitId } : {};
  const range = resolvePeriodRange(q.period, anchor);
  const rangeStart = jakartaDayStart(range.from);
  const rangeEnd = new Date(jakartaDayStart(range.to).getTime() + DAY_MS);
  const year = Number(anchor.slice(0, 4));
  const canTarget = report.showTarget;
  const canReceivableList = has(req, 'receivable:view');

  const [yearly, yearTargets, units, inProcess, invoices, readyRows, openDiscrepancies, bankLines, lastImport, finals, returned] = await Promise.all([
    // Grafik per bulan: realisasi Final setahun.
    buildPeriodicReport(req, { period: 'YEARLY', date: `${year}-01-01`, businessUnitId: unitId, revenueType: q.revenueType }),
    canTarget
      ? prisma.revenueTarget.findMany({
          where: { year, ...unitWhere },
          select: { month: true, amount: true, businessUnitId: true },
        })
      : Promise.resolve([] as Array<{ month: number; amount: unknown; businessUnitId: string }>),
    loadRevenueUnits(),
    // Dalam proses: sudah dikirim Staf Unit, belum Final.
    prisma.payment.findMany({
      where: { revenueType: q.revenueType ?? { not: null }, status: { not: 'VOID' }, approvalStatus: { in: ['PENDING_APPROVAL', 'UNIT_VERIFIED'] }, ...unitWhere },
      select: { grossAmount: true, customerInvoiceId: true, approvalStatus: true },
    }),
    prisma.customerInvoice.findMany({
      where: { ...RECEIVABLE_INVOICE_WHERE, approvalStatus: 'APPROVED', status: { in: OPEN_INVOICE_STATUSES }, ...unitWhere },
      select: {
        id: true,
        docNumber: true,
        dueDate: true,
        balanceDue: true,
        totalAmount: true,
        paidAmount: true,
        businessUnitId: true,
        businessUnit: { select: { code: true } },
        customer: { select: { name: true } },
        collectionReminderCount: true,
        lastCollectionRemindedAt: true,
        payments: { where: { revenueType: { not: null }, approvalStatus: 'APPROVED' }, select: { paymentStage: true } },
      },
    }),
    computeThreeWay(prisma, { revenueType: { not: null }, status: { not: 'VOID' }, ...READY_FOR_TREASURER_WHERE, ...unitWhere }, 1000),
    prisma.revenueDiscrepancy.findMany({ where: { resolvedAt: null, ...unitWhere }, select: { status: true } }),
    prisma.bankStatementLine.count({
      where: { direction: 'CREDIT', matchStatus: { in: ['UNMATCHED', 'NEEDS_REVIEW'] }, bankAccount: { domain: 'PENERIMAAN' } },
    }),
    prisma.bankStatementImport.findFirst({
      where: { bankAccount: { domain: 'PENERIMAAN' } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    // Rincian per layanan dan pelunasan piutang dalam periode (Final).
    prisma.payment.findMany({
      where: {
        revenueType: q.revenueType ?? { not: null },
        status: { not: 'VOID' },
        approvalStatus: 'APPROVED',
        paymentDate: { gte: rangeStart, lt: rangeEnd },
        ...unitWhere,
      },
      select: { rincianLabel: true, revenueType: true, grossAmount: true, customerInvoiceId: true },
    }),
    prisma.payment.count({ where: { revenueType: { not: null }, approvalStatus: 'DRAFT', rejectionReason: { not: null }, status: { not: 'VOID' }, ...unitWhere } }),
  ]);

  // Grafik: realisasi dan target per bulan.
  const targetByMonth = new Map<number, bigint>();
  for (const t of yearTargets) targetByMonth.set(t.month, (targetByMonth.get(t.month) ?? 0n) + toCents(t.amount as never));
  const monthly = yearly.rows.map((r, i) => ({
    month: i + 1,
    label: r.label.split(' ')[0].slice(0, 3),
    realization: r.total,
    target: canTarget ? money(targetByMonth.get(i + 1) ?? 0n) : null,
  }));

  // Dalam proses.
  let processCents = 0n;
  let waitInvoice = 0;
  let atTreasurer = 0;
  for (const p of inProcess) {
    processCents += toCents(p.grossAmount);
    if (p.approvalStatus === 'PENDING_APPROVAL' && !p.customerInvoiceId) waitInvoice += 1;
    else atTreasurer += 1;
  }

  // Piutang.
  const now = Date.now();
  const today = jakartaDayStart(todayJakarta()).getTime();
  const aging = Object.fromEntries(AGING_ORDER.map((k) => [k, { amount: 0n, count: 0 }])) as Record<Aging, { amount: bigint; count: number }>;
  const perUnitReceivable = new Map<string, bigint>();
  const perCustomer = new Map<string, { name: string; unitCode: string; amount: bigint }>();
  let recvTotal = 0n;
  let overdueCents = 0n;
  let overdueCount = 0;
  let overdueNeverReminded = 0;
  let dueSoonCents = 0n;
  let dueSoonCount = 0;
  const open = invoices.filter((inv) => toCents(inv.balanceDue) > 0n);
  const list = open.map((inv) => {
    const bal = toCents(inv.balanceDue);
    const daysOverdue = Math.floor((today - jakartaDayStart(new Date(inv.dueDate.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10)).getTime()) / DAY_MS);
    const bucket = agingOf(daysOverdue);
    aging[bucket].amount += bal;
    aging[bucket].count += 1;
    recvTotal += bal;
    if (daysOverdue > 0) {
      overdueCents += bal;
      overdueCount += 1;
      if (!inv.collectionReminderCount) overdueNeverReminded += 1;
    } else if (daysOverdue >= -7) {
      dueSoonCents += bal;
      dueSoonCount += 1;
    }
    perUnitReceivable.set(inv.businessUnitId, (perUnitReceivable.get(inv.businessUnitId) ?? 0n) + bal);
    const custKey = `${inv.customer?.name ?? '-'}|${inv.businessUnit?.code ?? ''}`;
    const c = perCustomer.get(custKey) ?? { name: inv.customer?.name ?? '-', unitCode: inv.businessUnit?.code ?? '', amount: 0n };
    c.amount += bal;
    perCustomer.set(custKey, c);
    const stages = inv.payments.map((p) => p.paymentStage);
    return {
      id: inv.id,
      docNumber: inv.docNumber,
      customerName: inv.customer?.name ?? null,
      unitCode: inv.businessUnit?.code ?? null,
      dueDate: inv.dueDate.toISOString().slice(0, 10),
      daysOverdue,
      balanceDue: money(bal),
      totalAmount: fromCents(toCents(inv.totalAmount)),
      stage: !stages.length ? 'BELUM_BAYAR' : stages.includes('TERMIN') ? 'TERMIN' : 'UANG_MUKA',
      paidCount: stages.length,
      reminderCount: inv.collectionReminderCount,
      lastRemindedAt: inv.lastCollectionRemindedAt ? inv.lastCollectionRemindedAt.toISOString() : null,
    };
  });
  list.sort((a, b) => b.daysOverdue - a.daysOverdue);

  let collectedCents = 0n;
  for (const p of finals) if (p.customerInvoiceId) collectedCents += toCents(p.grossAmount);

  // Rekonsiliasi (antrean Bendahara, belum Final).
  const recon = {
    total: readyRows.length,
    cocok: readyRows.filter((r) => r.result === 'COCOK').length,
    selisih: readyRows.filter((r) => r.result === 'SELISIH').length,
    belumLengkap: readyRows.filter((r) => r.result === 'BELUM_LENGKAP').length,
    openDiscrepancies: openDiscrepancies.length,
    waitingUnitManager: openDiscrepancies.filter((d) => d.status === 'SELISIH').length,
    unmatchedBankLines: unitScoped ? null : bankLines,
    lastImportAt: unitScoped ? null : lastImport?.createdAt.toISOString() ?? null,
  };

  // Rincian per layanan (Manajer Unit dan filter unit).
  const byRincian = new Map<string, { label: string; revenueType: string; count: number; amount: bigint }>();
  for (const p of finals) {
    const label = (p.rincianLabel || 'Tanpa rincian').trim();
    const key = `${label.toLowerCase()}|${p.revenueType}`;
    const row = byRincian.get(key) ?? { label, revenueType: p.revenueType ?? 'EKSTERNAL', count: 0, amount: 0n };
    row.count += 1;
    row.amount += toCents(p.grossAmount);
    byRincian.set(key, row);
  }

  // Target bulan depan yang belum diisi (untuk GM PMO).
  let missingNextMonthTargets: string[] = [];
  if (has(req, 'revenuetarget:create')) {
    const [y, m] = todayJakarta().split('-').map(Number);
    const nextY = m === 12 ? y + 1 : y;
    const nextM = m === 12 ? 1 : m + 1;
    const filled = await prisma.revenueTarget.findMany({ where: { year: nextY, month: nextM }, select: { businessUnitId: true } });
    const filledIds = new Set(filled.map((t) => t.businessUnitId));
    missingNextMonthTargets = units.filter((u) => !filledIds.has(u.id)).map((u) => u.code);
  }

  // Target vs realisasi per layanan, hanya untuk pemegang target (tanpa filter jenis).
  const serviceTargets = canTarget ? await buildServiceTargets(range, unitId, units) : null;

  const perUnit = report.perUnit
    .filter((u) => !unitId || u.unitId === unitId)
    .map((u) => ({
      ...u,
      receivable: money(perUnitReceivable.get(u.unitId) ?? 0n),
    }));

  return {
    period: q.period,
    range: report.range,
    scope: { unitScoped, businessUnitId: unitId ?? null, unitCode: unitId ? units.find((u) => u.id === unitId)?.code ?? null : null },
    showTarget: canTarget,
    totals: report.totals,
    sources: report.sources,
    perUnit,
    monthly,
    inProcess: { amount: money(processCents), count: inProcess.length, waitInvoice, atTreasurer },
    receivables: {
      total: money(recvTotal),
      count: open.length,
      customerCount: new Set(open.map((i) => i.customer?.name ?? '-')).size,
      overdue: money(overdueCents),
      overdueCount,
      overdueNeverReminded,
      dueSoon: money(dueSoonCents),
      dueSoonCount,
      collected: money(collectedCents),
      aging: AGING_ORDER.map((k) => ({ bucket: k, amount: money(aging[k].amount), count: aging[k].count })),
      topCustomers: [...perCustomer.values()]
        .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
        .slice(0, 5)
        .map((c) => ({ name: c.name, unitCode: c.unitCode, amount: money(c.amount) })),
      list: canReceivableList ? list.slice(0, 50) : null,
    },
    reconciliation: recon,
    serviceTargets,
    rincian: [...byRincian.values()]
      .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
      .map((r) => ({ label: r.label, revenueType: r.revenueType, count: r.count, amount: money(r.amount) })),
    actions: {
      returnedToStaff: returned,
      waitInvoice,
      missingNextMonthTargets,
      unitsBelowTarget: canTarget
        ? perUnit.filter((u) => u.achievement != null && u.achievement < BELOW_TARGET_PCT).map((u) => u.unitCode)
        : [],
    },
    generatedAt: new Date(now).toISOString(),
  };
}

revenueDashboardRouter.get('/', requirePermission('revenuereport:view'), async (req, res, next) => {
  try {
    const data = await buildRevenueDashboard(req, querySchema.parse(req.query));
    res.json({ success: true, data, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});
