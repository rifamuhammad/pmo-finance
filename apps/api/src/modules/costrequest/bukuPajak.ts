/**
 * FIN-54 Buku Pajak Pengeluaran.
 * Rekap PPh yang dipotong dari vendor saat Bendahara membayar pengadaan (FIN-49), per masa pajak dan jenis PPh,
 * beserta status setornya. Bendahara mencatat setor, lalu jurnal dibuat per unit: debit Utang PPh, kredit Bank.
 * Bagian Penerimaan menyusul setelah modul Penerimaan digabung.
 */
import type { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { createOrGetBalancedJournal } from '../../shared/accounting-engine.js';
import { AppError, requireAuth, requirePermission } from '../../middleware/auth.js';
import { CR_STATUS, hasPermission } from './flow.js';
import { PPH_TYPES, pphAccountCode, serializeTax, type PphType } from './pajak.js';
import {
  assertTaxBookRevision,
  buildTaxBookExcel,
  taxBookExportSchema,
  taxBookQuerySchema,
  taxBookReportFor,
  taxBookRevisionOf,
} from './bukuPajakMutasi.js';

export const bukuPajakRouter = Router();
bukuPajakRouter.use(requireAuth);

type User = NonNullable<Express.Request['user']>;
const VIEW = ['report:view', 'accounting:view', 'procurement:finalize'];
const canView = (u: User) => VIEW.some((p) => hasPermission(u, p));
const canRemit = (u: User) => hasPermission(u, 'procurement:finalize');
const rp = (c: bigint) => `Rp ${Number(fromCents(c)).toLocaleString('id-ID')}`;

/** Tanggal di zona Jakarta, format YYYY-MM-DD. */
const jakartaDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(d);
const pphLabel = (t: string) => (t in PPH_TYPES ? PPH_TYPES[t as PphType].label : t);

interface UnitShare {
  businessUnitId: string;
  amount: number;
  journalId?: string;
}

/** PPh dipotong per transaksi di satu tahun pajak, dihitung dengan rumus yang sama seperti saat membayar. */
export async function withheldRows(year: number, db: Prisma.TransactionClient = prisma) {
  const from = new Date(`${year}-01-01T00:00:00+07:00`);
  const to = new Date(`${year + 1}-01-01T00:00:00+07:00`);
  const crs = await db.costRequest.findMany({
    where: { status: CR_STATUS.SELESAI, paidAt: { gte: from, lt: to }, pphType: { notIn: ['NONE'] } },
    include: {
      businessUnit: { select: { id: true, code: true, name: true } },
      selectedVendor: { select: { name: true, taxIdNpwp: true } },
    },
    orderBy: { paidAt: 'asc' },
  });
  return crs
    .map((cr) => {
      const tax = serializeTax(cr);
      return {
        id: cr.id,
        docNumber: cr.docNumber,
        title: cr.title,
        paidAt: cr.paidAt!,
        period: jakartaDate(cr.paidAt!).slice(0, 7),
        unit: cr.businessUnit,
        vendor: cr.selectedVendor?.name ?? '-',
        npwp: cr.selectedVendor?.taxIdNpwp ?? null,
        pphType: cr.pphType!,
        pphLabel: pphLabel(cr.pphType!),
        accountCode: pphAccountCode(cr.pphType),
        rate: tax.pphRate,
        total: tax.total,
        dpp: tax.dpp,
        ppn: tax.ppn,
        pph: tax.pph,
        // PPh ditanggung PMO: tidak dipotong dari vendor, tapi tetap disetor PMO.
        borne: tax.pphBorne,
      };
    })
    .filter((r) => r.pph > 0);
}

type Row = Awaited<ReturnType<typeof withheldRows>>[number];

/** Sisa belum disetor per unit untuk satu masa pajak dan jenis PPh. */
function outstandingByUnit(rows: Row[], remittances: { units: unknown }[]) {
  const map = new Map<string, bigint>();
  for (const r of rows) map.set(r.unit.id, (map.get(r.unit.id) ?? 0n) + toCents(String(r.pph)));
  for (const t of remittances) {
    for (const u of (t.units as UnitShare[]) ?? []) map.set(u.businessUnitId, (map.get(u.businessUnitId) ?? 0n) - toCents(String(u.amount)));
  }
  return map;
}

bukuPajakRouter.get('/', async (req, res, next) => {
  try {
    const user = req.user!;
    if (!canView(user)) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka Buku Pajak.');
    const year = Number(req.query.year) || Number(jakartaDate(new Date()).slice(0, 4));
    const rows = await withheldRows(year);
    const remittances = await prisma.taxRemittance.findMany({
      where: { period: { startsWith: `${year}-` } },
      include: { bankAccount: { select: { bankName: true, accountNumberMasked: true } } },
      orderBy: { paidAt: 'asc' },
    });

    const keys = new Set([...rows.map((r) => `${r.period}|${r.pphType}`), ...remittances.map((t) => `${t.period}|${t.pphType}`)]);
    const masa = [...keys]
      .sort()
      .map((k) => {
        const [period, pphType] = k.split('|');
        const rs = rows.filter((r) => r.period === period && r.pphType === pphType);
        const ts = remittances.filter((t) => t.period === period && t.pphType === pphType);
        const withheld = rs.reduce((s, r) => s + toCents(String(r.pph)), 0n);
        const remitted = ts.reduce((s, t) => s + toCents(t.amount), 0n);
        const outstanding = withheld - remitted;
        return {
          period,
          pphType,
          pphLabel: pphLabel(pphType),
          accountCode: pphAccountCode(pphType),
          count: rs.length,
          dpp: rs.reduce((s, r) => s + r.dpp, 0),
          withheld: Number(fromCents(withheld)),
          remitted: Number(fromCents(remitted)),
          outstanding: Number(fromCents(outstanding)),
          status: outstanding === 0n ? 'DISETOR' : remitted === 0n ? 'BELUM_DISETOR' : outstanding > 0n ? 'SEBAGIAN' : 'LEBIH_SETOR',
          remittances: ts.map((t) => ({
            id: t.id,
            amount: Number(t.amount),
            paidAt: t.paidAt,
            reference: t.reference,
            bank: `${t.bankAccount.bankName} ${t.bankAccount.accountNumberMasked}`,
            createdByName: t.createdByName,
          })),
        };
      });

    const sum = (f: (m: (typeof masa)[number]) => number) => masa.reduce((s, m) => s + f(m), 0);
    res.json({
      success: true,
      data: {
        year,
        rows,
        masa,
        totals: {
          withheld: sum((m) => m.withheld),
          remitted: sum((m) => m.remitted),
          outstanding: sum((m) => m.outstanding),
          ppn: rows.reduce((s, r) => s + r.ppn, 0),
          transactions: rows.length,
        },
        canRemit: canRemit(user),
        bankAccounts: canRemit(user)
          ? await prisma.bankAccount.findMany({ where: { isActive: true }, select: { id: true, bankName: true, accountNumberMasked: true }, orderBy: { code: 'asc' } })
          : [],
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Mutasi Buku Pajak bulanan berbasis jurnal kewajiban pajak dengan saldo berjalan dan telusur referensi. */
bukuPajakRouter.get('/mutasi', async (req, res, next) => {
  try {
    const user = req.user!;
    if (!canView(user)) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka Buku Pajak.');
    const { month, taxAccount } = taxBookQuerySchema.parse(req.query);
    const report = await taxBookReportFor(month, taxAccount);
    res.json({
      success: true,
      data: { ...report, revision: taxBookRevisionOf(report) },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

/** Ekspor Excel (.xlsx) mutasi Buku Pajak bulanan memakai hitungan yang sama dengan layar. */
bukuPajakRouter.get('/mutasi/export', async (req, res, next) => {
  try {
    const user = req.user!;
    if (!canView(user)) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk mengunduh Buku Pajak.');
    const { month, taxAccount, revision } = taxBookExportSchema.parse(req.query);
    const report = await taxBookReportFor(month, taxAccount);
    assertTaxBookRevision(report, revision);
    const buffer = await buildTaxBookExcel(report);
    const suffix = taxAccount === 'ALL' ? '' : `-${taxAccount}`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="buku-pajak-${month}${suffix}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

const remitSchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Masa pajak tidak valid.'),
  pphType: z.enum(Object.keys(PPH_TYPES).filter((k) => k !== 'NONE') as [string, ...string[]]),
  paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal setor tidak valid.'),
  reference: z.string().trim().min(5, 'Isi NTPN atau nomor bukti setor, minimal 5 karakter.').max(60),
  bankAccountId: z.string().uuid('Pilih rekening bank.'),
});

/** Bendahara mencatat setor PPh satu masa pajak dan jenis. Nominal = seluruh sisa yang belum disetor. */
bukuPajakRouter.post('/setor', requirePermission('procurement:finalize'), async (req, res, next) => {
  try {
    const user = req.user!;
    const body = remitSchema.parse(req.body);
    const paidAt = new Date(`${body.paidAt}T00:00:00+07:00`);
    if (body.paidAt > jakartaDate(new Date())) throw new AppError(400, 'FUTURE_DATE', 'Tanggal setor tidak boleh setelah hari ini.');
    if (body.paidAt.slice(0, 7) < body.period) throw new AppError(400, 'BEFORE_PERIOD', 'Tanggal setor tidak boleh sebelum masa pajaknya.');

    const created = await prisma.$transaction(async (tx) => {
      // Kunci per masa dan jenis supaya dua setor bersamaan tidak dobel.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`setor-pph-${body.period}-${body.pphType}`}))`;
      const year = Number(body.period.slice(0, 4));
      const rows = (await withheldRows(year)).filter((r) => r.period === body.period && r.pphType === body.pphType);
      const prior = await tx.taxRemittance.findMany({ where: { period: body.period, pphType: body.pphType } });
      const perUnit = [...outstandingByUnit(rows, prior)].filter(([, c]) => c > 0n);
      const total = perUnit.reduce((s, [, c]) => s + c, 0n);
      if (total <= 0n) throw new AppError(409, 'NOTHING_TO_REMIT', 'Tidak ada PPh yang belum disetor untuk masa dan jenis ini.');

      const bank = await tx.bankAccount.findFirst({ where: { id: body.bankAccountId, isActive: true } });
      if (!bank) throw new AppError(400, 'BANK_ACCOUNT_NOT_FOUND', 'Rekening bank tidak ditemukan atau tidak aktif.');
      const liability = pphAccountCode(body.pphType)!;
      const coa = await tx.chartOfAccount.findMany({ where: { code: { in: [liability, bank.glAccountCode] } }, select: { code: true } });
      const missing = [liability, bank.glAccountCode].filter((c) => !coa.some((a) => a.code === c));
      if (missing.length) throw new AppError(409, 'COA_NOT_FOUND', `Kode akun ${missing.join(', ')} belum ada di bagan akun.`);
      const fiscal = await tx.fiscalPeriod.findFirst({
        where: { startDate: { lte: paidAt }, endDate: { gte: paidAt }, isClosed: false, status: 'OPEN' },
        orderBy: { startDate: 'desc' },
      });
      if (!fiscal) throw new AppError(409, 'FISCAL_PERIOD_NOT_OPEN', `Belum ada periode akuntansi terbuka untuk tanggal ${body.paidAt}.`);

      const remittance = await tx.taxRemittance.create({
        data: {
          period: body.period,
          pphType: body.pphType,
          amount: fromCents(total),
          paidAt,
          reference: body.reference,
          bankAccountId: bank.id,
          units: [],
          createdById: user.userId,
          createdByName: user.fullName,
        },
      });
      const units: UnitShare[] = [];
      for (const [businessUnitId, cents] of perUnit) {
        const journal = await createOrGetBalancedJournal(
          {
            monthly: true,
            entryDate: paidAt,
            fiscalPeriodId: fiscal.id,
            businessUnitId,
            sourceType: 'TAX_REMITTANCE',
            sourceId: remittance.id,
            sourceDocNumber: body.reference,
            idempotencyKey: `TAX_REMITTANCE_${remittance.id}_${businessUnitId}`,
            description: `Setor ${pphLabel(body.pphType)} masa ${body.period} (NTPN ${body.reference})`,
            createdById: user.userId,
            createdByName: user.fullName,
            lines: [
              { accountCode: liability, description: `Setor ${pphLabel(body.pphType)} masa ${body.period}`, debit: fromCents(cents), credit: '0' },
              { accountCode: bank.glAccountCode, description: `Setor pajak dari ${bank.bankName} ${bank.accountNumberMasked}`, debit: '0', credit: fromCents(cents) },
            ],
          },
          tx
        );
        units.push({ businessUnitId, amount: Number(fromCents(cents)), journalId: journal.id });
      }
      await tx.taxRemittance.update({ where: { id: remittance.id }, data: { units: units as never } });
      await recordAuditLog(
        {
          actorId: user.userId,
          actorName: user.fullName,
          actorRole: user.roleCode,
          action: 'TAX_REMITTED',
          module: 'BUKU_PAJAK',
          entityType: 'TaxRemittance',
          entityId: remittance.id,
          entityCode: body.reference,
          summary: `Setor ${pphLabel(body.pphType)} masa ${body.period} sebesar ${rp(total)}, NTPN ${body.reference}`,
          afterData: { ...body, amount: Number(fromCents(total)), units } as never,
          requestId: req.requestId,
        },
        tx as never
      );
      return { id: remittance.id, amount: Number(fromCents(total)), units };
    });
    res.status(201).json({ success: true, data: created, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** FIN-58: PPh dipotong yang belum disetor untuk satu masa pajak (YYYY-MM), semua jenis. Dipakai daftar cek tutup buku. */
export async function outstandingPph(period: string, db: Prisma.TransactionClient = prisma) {
  const rows = (await withheldRows(Number(period.slice(0, 4)), db)).filter((r) => r.period === period);
  const withheld = rows.reduce((s, r) => s + toCents(String(r.pph)), 0n);
  const remitted = (await db.taxRemittance.findMany({ where: { period } })).reduce((s, t) => s + toCents(t.amount), 0n);
  return Number(fromCents(withheld - remitted));
}
