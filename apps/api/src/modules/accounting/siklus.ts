/**
 * FIN-58 Siklus akuntansi bulanan dengan kaidah UT (bagan akun UT, ISAK 335).
 * PMO tidak punya staf akuntansi, jadi siklusnya dibuat otomatis:
 * - Jurnal tercatat sendiri dari transaksi (pembayaran, setor pajak, penerimaan).
 * - Daftar cek tutup buku dihitung sistem.
 * - Manager Keuangan menutup bulan dengan satu klik. Saat itu penyusutan aset dicatat otomatis lalu bulan dikunci.
 * - Jurnal koreksi hanya untuk salah catat, dibuat Manager Keuangan.
 * Keputusan Syah (PM) 10 Desember 2026: yang menutup buku adalah Manager Keuangan.
 * TODO: jurnal penutup tahunan menunggu keputusan akun block grant.
 */
import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { createOrGetBalancedJournal, monthPeriodFor } from '../../shared/accounting-engine.js';
import { AppError, requireAuth } from '../../middleware/auth.js';
import { periodRange } from '../../shared/periodFilter.js';
import { CR_STATUS } from '../costrequest/flow.js';
import { outstandingPph } from '../costrequest/bukuPajak.js';
import { runDepreciation } from '../assets/routes.js';

export const siklusRouter = Router();
siklusRouter.use(requireAuth);

type User = NonNullable<Express.Request['user']>;
const has = (u: User, p: string) => u.permissions.includes('*') || u.permissions.includes(p);
const canView = (u: User) => has(u, 'accounting:view') || has(u, 'report:view');
/** Yang menutup buku dan membuat jurnal koreksi. */
const CLOSER_ROLES = ['FINANCE_MANAGER', 'SUPER_ADMIN'];
const isCloser = (u: User) => CLOSER_ROLES.includes(u.roleCode);
const SHIFT = 7 * 3600 * 1000;
const money = (c: bigint) => Number(fromCents(c));

function requireView(req: Express.Request) {
  if (!canView(req.user!)) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka tutup buku.');
}
function requireCloser(req: Express.Request) {
  if (!isCloser(req.user!)) throw new AppError(403, 'FORBIDDEN_ROLE', 'Tutup buku dan jurnal koreksi dilakukan oleh Manager Keuangan.');
}

export const ADJUSTMENT_TYPES = {
  KOREKSI: 'Koreksi salah catat',
  AKRUAL: 'Akrual (beban atau pendapatan yang belum dicatat)',
  DIBAYAR_DIMUKA: 'Beban dibayar di muka yang sudah terpakai',
  PENYUSUTAN: 'Penyusutan aset tetap',
} as const;

/** Rentang bulan dalam jam Jakarta (lihat periodRange). */
const monthRange = (p: { startDate: Date; endDate: Date }) => ({ start: new Date(p.startDate.getTime() - SHIFT), end: new Date(p.endDate.getTime() - SHIFT) });

async function loadMonth(id: string) {
  const p = await prisma.fiscalPeriod.findUnique({ where: { id } });
  if (!p || !p.code.startsWith('FP-')) throw new AppError(404, 'PERIOD_NOT_FOUND', 'Periode bulanan tidak ditemukan.');
  return p;
}
type Month = Awaited<ReturnType<typeof loadMonth>>;

function prevCode(code: string) {
  const [y, m] = code.slice(3).split('-').map(Number);
  const d = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  return `FP-${d.y}-${String(d.m).padStart(2, '0')}`;
}

interface Check {
  key: string;
  label: string;
  ok: boolean;
  required: boolean;
  detail: string;
  link?: string;
}

/** Daftar cek tutup buku satu bulan. Yang wajib harus lolos sebelum ditutup, peringatan hanya diingatkan. */
async function checklist(p: Month): Promise<Check[]> {
  const { start, end } = monthRange(p);
  const checks: Check[] = [];

  const prev = await prisma.fiscalPeriod.findUnique({ where: { code: prevCode(p.code) } });
  checks.push({
    key: 'bulan_sebelumnya',
    label: 'Bulan sebelumnya sudah ditutup',
    ok: !prev || prev.status === 'CLOSED',
    required: true,
    detail: !prev ? 'Tidak ada bulan sebelumnya di tahun buku ini.' : prev.status === 'CLOSED' ? `${prev.name} sudah ditutup.` : `${prev.name} belum ditutup. Tutup buku dilakukan berurutan.`,
  });

  const imports = await prisma.bankStatementImport.findMany({
    where: { lines: { some: { transactionDate: { gte: start, lte: end } } } },
    select: { importNumber: true, status: true, bankAccount: { select: { bankName: true, accountNumberMasked: true } } },
  });
  const openImports = imports.filter((i) => i.status !== 'FINALIZED');
  checks.push({
    key: 'rekonsiliasi',
    label: 'Rekening koran bulan ini sudah direkonsiliasi dan dikunci',
    ok: imports.length > 0 && openImports.length === 0,
    required: true,
    detail: !imports.length
      ? 'Belum ada rekening koran untuk bulan ini. Bendahara mengupload dan mengunci di Rekonsiliasi Bulanan.'
      : openImports.length
        ? `Belum dikunci: ${openImports.map((i) => `${i.bankAccount.bankName} ${i.bankAccount.accountNumberMasked}`).join(', ')}.`
        : `${imports.length} rekening koran sudah dikunci.`,
    link: '/reconciliation',
  });

  const unpaid = await prisma.costRequest.count({ where: { status: CR_STATUS.MENUNGGU_BENDAHARA, ratifiedAt: { lte: end } } });
  checks.push({
    key: 'pembayaran',
    label: 'Pengadaan yang sudah disahkan GM sudah dibayar',
    ok: unpaid === 0,
    required: false,
    detail: unpaid ? `${unpaid} pengadaan disahkan sampai akhir bulan ini tetapi belum dibayar. Bebannya baru tercatat saat dibayar.` : 'Tidak ada pembayaran yang tertunda.',
    link: '/pengeluaran/pencatatan',
  });

  const prevMasa = prevCode(p.code).slice(3);
  const pph = await outstandingPph(prevMasa);
  checks.push({
    key: 'pajak',
    label: 'PPh masa sebelumnya sudah disetor',
    ok: pph <= 0,
    required: false,
    detail: pph > 0 ? `PPh masa ${prevMasa} sebesar Rp ${pph.toLocaleString('id-ID')} belum disetor.` : `Tidak ada PPh masa ${prevMasa} yang tertunda.`,
    link: '/laporan/buku-pajak',
  });

  const assets = await prisma.fixedAsset.count({ where: { status: 'ACTIVE' } });
  checks.push({
    key: 'penyusutan',
    label: 'Penyusutan aset tetap',
    ok: true,
    required: false,
    detail: assets ? `${assets} aset aktif. Penyusutannya dicatat otomatis saat bulan ditutup.` : 'Belum ada aset tetap aktif.',
  });

  const sums = await prisma.journalLine.aggregate({
    where: { journalEntry: { status: { in: ['POSTED', 'REVERSED'] }, entryDate: { lte: end } } },
    _sum: { debit: true, credit: true },
  });
  const d = toCents(sums._sum.debit ?? 0);
  const c = toCents(sums._sum.credit ?? 0);
  checks.push({
    key: 'seimbang',
    label: 'Neraca saldo seimbang',
    ok: d === c,
    required: true,
    detail: d === c ? `Debit dan kredit sama, Rp ${money(d).toLocaleString('id-ID')}.` : `Selisih Rp ${money(d - c).toLocaleString('id-ID')}. Periksa jurnal di Buku Besar.`,
    link: '/laporan/buku-besar',
  });
  return checks;
}

/** Bulan yang belum ditutup. LOCKED adalah kunci lama dari data awal, tetap bisa ditutup. */
const editable = (p: Month) => p.status !== 'CLOSED';

function serializeMonth(p: Month, user: User, extra: Record<string, unknown> = {}) {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    startDate: p.startDate,
    endDate: p.endDate,
    status: p.status,
    closedAt: p.closedAt,
    closedByName: p.closedByName,
    closeNote: p.closeNote,
    reopenReason: p.reopenReason,
    can: {
      correct: p.status === 'OPEN' && isCloser(user),
      close: editable(p) && isCloser(user),
      reopen: p.status === 'CLOSED' && isCloser(user),
    },
    ...extra,
  };
}

// ---------------------------------------------------------------- Bulan
siklusRouter.get('/bulan', async (req, res, next) => {
  try {
    requireView(req);
    const year = Number(req.query.year) || new Date().getFullYear();
    const months = await prisma.fiscalPeriod.findMany({ where: { code: { startsWith: `FP-${year}-` } }, orderBy: { code: 'asc' } });
    res.json({ success: true, data: months.map((m) => serializeMonth(m, req.user!)), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

siklusRouter.get('/bulan/:id', async (req, res, next) => {
  try {
    requireView(req);
    const p = await loadMonth(req.params.id);
    const corrections = await prisma.journalEntry.findMany({
      where: { fiscalPeriodId: p.id, entryKind: 'PENYESUAIAN' },
      include: { lines: { include: { account: { select: { name: true } } } }, businessUnit: { select: { code: true } } },
      orderBy: { entryDate: 'asc' },
    });
    const checks = await checklist(p);
    res.json({
      success: true,
      data: {
        ...serializeMonth(p, req.user!),
        checks,
        ready: checks.filter((c) => c.required).every((c) => c.ok),
        adjustmentTypes: ADJUSTMENT_TYPES,
        corrections: corrections.map((j) => ({
          id: j.id,
          journalNumber: j.journalNumber,
          entryDate: j.entryDate,
          adjustmentType: j.adjustmentType,
          sourceType: j.sourceType,
          description: j.description,
          unit: j.businessUnit.code,
          status: j.status,
          amount: Number(j.totalDebit),
          createdByName: j.createdByName,
          lines: j.lines.map((l) => ({ accountCode: l.accountCode, accountName: l.account.name, description: l.description, debit: Number(l.debit), credit: Number(l.credit) })),
        })),
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- Jurnal koreksi
const correctionSchema = z.object({
  adjustmentType: z.enum(Object.keys(ADJUSTMENT_TYPES) as [keyof typeof ADJUSTMENT_TYPES]).default('KOREKSI'),
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal tidak valid.'),
  businessUnitId: z.string().uuid('Pilih unit.'),
  description: z.string().trim().min(10, 'Tulis alasan koreksi, minimal 10 karakter.').max(300),
  lines: z
    .array(
      z.object({
        accountCode: z.string().min(3),
        description: z.string().trim().max(200).optional(),
        debit: z.number().min(0),
        credit: z.number().min(0),
      })
    )
    .min(2, 'Jurnal minimal dua baris: satu debit dan satu kredit.'),
});

/** Jurnal koreksi untuk salah catat. Masuk kolom penyesuaian di neraca lajur. */
siklusRouter.post('/bulan/:id/koreksi', async (req, res, next) => {
  try {
    requireCloser(req);
    const user = req.user!;
    const p = await loadMonth(req.params.id);
    const body = correctionSchema.parse(req.body);
    if (p.status !== 'OPEN') throw new AppError(409, 'PERIOD_NOT_OPEN', `${p.name} sudah ditutup atau dikunci. Buka kembali dulu untuk menambah koreksi.`);
    const entryDate = new Date(`${body.entryDate}T12:00:00+07:00`);
    const month = await monthPeriodFor(prisma, entryDate);
    if (month?.id !== p.id) throw new AppError(400, 'DATE_OUTSIDE_PERIOD', `Tanggal koreksi harus di dalam ${p.name}.`);
    for (const l of body.lines) {
      if ((l.debit > 0) === (l.credit > 0)) throw new AppError(400, 'INVALID_LINE', 'Setiap baris diisi debit atau kredit saja, tidak keduanya dan tidak kosong.');
    }
    const codes = [...new Set(body.lines.map((l) => l.accountCode))];
    const found = await prisma.chartOfAccount.findMany({ where: { code: { in: codes }, isActive: true }, select: { code: true } });
    const missing = codes.filter((c) => !found.some((f) => f.code === c));
    if (missing.length) throw new AppError(400, 'COA_NOT_FOUND', `Kode akun ${missing.join(', ')} tidak ada di bagan akun.`);

    const journal = await prisma.$transaction(async (tx) => {
      const j = await createOrGetBalancedJournal(
        {
          monthly: true,
          entryKind: 'PENYESUAIAN',
          adjustmentType: body.adjustmentType,
          entryDate,
          businessUnitId: body.businessUnitId,
          sourceType: 'ADJUSTMENT',
          sourceDocNumber: p.code,
          idempotencyKey: `ADJUSTMENT_${crypto.randomUUID()}`,
          description: `Koreksi ${p.name}: ${body.description}`,
          createdById: user.userId,
          createdByName: user.fullName,
          lines: body.lines.map((l) => ({ accountCode: l.accountCode, description: l.description || body.description, debit: l.debit.toFixed(2), credit: l.credit.toFixed(2) })),
        },
        tx
      );
      await recordAuditLog(
        {
          actorId: user.userId,
          actorName: user.fullName,
          actorRole: user.roleCode,
          action: 'CORRECTION_POSTED',
          module: 'ACCOUNTING',
          entityType: 'JournalEntry',
          entityId: j.id,
          entityCode: j.journalNumber,
          summary: `Jurnal koreksi ${j.journalNumber} (${body.adjustmentType}) untuk ${p.name}`,
          afterData: body as never,
          requestId: req.requestId,
        },
        tx as never
      );
      return j;
    });
    res.status(201).json({ success: true, data: { id: journal.id, journalNumber: journal.journalNumber }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- Tutup buku
const noteSchema = z.object({ note: z.string().trim().max(1000).optional() });

/** Manager Keuangan menutup bulan: cek syarat, catat penyusutan, lalu kunci. */
siklusRouter.post('/bulan/:id/tutup', async (req, res, next) => {
  try {
    requireCloser(req);
    const user = req.user!;
    const { note } = noteSchema.parse(req.body ?? {});
    const p = await loadMonth(req.params.id);
    if (!editable(p)) throw new AppError(409, 'ALREADY_CLOSED', `${p.name} sudah ditutup.`);
    const failed = (await checklist(p)).filter((c) => c.required && !c.ok);
    if (failed.length) throw new AppError(409, 'CHECKLIST_NOT_MET', `Belum bisa ditutup: ${failed.map((c) => c.label.toLowerCase()).join('; ')}.`, failed);

    // Penyusutan dicatat dulu selagi bulan terbuka. Bulan yang dikunci cara lama dibuka sebentar untuk itu.
    const original = p.status;
    if (original !== 'OPEN') await prisma.fiscalPeriod.update({ where: { id: p.id }, data: { status: 'OPEN' } });
    let depreciation: { count: number; amount: number; journalNumber: string | null };
    try {
      const [y, m] = p.code.slice(3).split('-').map(Number);
      const r = await runDepreciation({ periodYear: y, periodMonth: m, postJournal: true }, { userId: user.userId, fullName: user.fullName, roleCode: user.roleCode });
      depreciation = { count: r.data.depreciatedCount, amount: r.data.totalDepreciationAmount, journalNumber: r.data.journalEntry?.journalNumber ?? null };
    } catch (err) {
      if (original !== 'OPEN') await prisma.fiscalPeriod.update({ where: { id: p.id }, data: { status: original } });
      throw err;
    }

    const guarded = await prisma.fiscalPeriod.updateMany({
      where: { id: p.id, status: 'OPEN' },
      data: { status: 'CLOSED', isClosed: true, closedAt: new Date(), closedById: user.userId, closedByName: user.fullName, closeNote: note || null, reopenReason: null },
    });
    if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Periode ini baru saja diubah orang lain. Muat ulang halaman.');
    await audit(
      user,
      req.requestId,
      p,
      'PERIOD_CLOSED',
      `Tutup buku ${p.name}${depreciation.count ? `, penyusutan ${depreciation.count} aset Rp ${depreciation.amount.toLocaleString('id-ID')}` : ''}`
    );
    res.json({ success: true, data: serializeMonth(await loadMonth(p.id), user, { depreciation }), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

/** Membuka kembali bulan terakhir yang ditutup, misalnya karena ada salah catat. Wajib dengan alasan. */
siklusRouter.post('/bulan/:id/buka', async (req, res, next) => {
  try {
    requireCloser(req);
    const user = req.user!;
    const { reason } = z.object({ reason: z.string().trim().min(10, 'Tulis alasan membuka kembali, minimal 10 karakter.').max(500) }).parse(req.body ?? {});
    const p = await loadMonth(req.params.id);
    if (p.status !== 'CLOSED') throw new AppError(409, 'NOT_CLOSED', `${p.name} belum ditutup.`);
    const [y, m] = p.code.slice(3).split('-').map(Number);
    const nextCode = m === 12 ? `FP-${y + 1}-01` : `FP-${y}-${String(m + 1).padStart(2, '0')}`;
    const next_ = await prisma.fiscalPeriod.findUnique({ where: { code: nextCode } });
    if (next_?.status === 'CLOSED') throw new AppError(409, 'NEXT_MONTH_CLOSED', `${next_.name} sudah ditutup. Buka kembali bulan yang paling akhir dulu.`);
    await prisma.fiscalPeriod.update({ where: { id: p.id }, data: { status: 'OPEN', isClosed: false, closedAt: null, closedById: null, closedByName: null, reopenReason: reason } });
    await audit(user, req.requestId, p, 'PERIOD_REOPENED', `Buku ${p.name} dibuka kembali: ${reason}`);
    res.json({ success: true, data: serializeMonth(await loadMonth(p.id), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

async function audit(user: User, requestId: string, p: Month, action: string, summary: string) {
  await recordAuditLog({
    actorId: user.userId,
    actorName: user.fullName,
    actorRole: user.roleCode,
    action,
    module: 'ACCOUNTING',
    entityType: 'FiscalPeriod',
    entityId: p.id,
    entityCode: p.code,
    summary,
    requestId,
  });
}

// ---------------------------------------------------------------- Neraca lajur
/**
 * Neraca lajur 10 kolom: Neraca Saldo, Penyesuaian, Neraca Saldo Disesuaikan, Laporan Aktivitas, Posisi Keuangan.
 * Neraca saldo memuat saldo awal (jurnal sebelum periode) ditambah mutasi periode selain penyesuaian.
 */
siklusRouter.get('/neraca-lajur', async (req, res, next) => {
  try {
    requireView(req);
    const range = await periodRange(req.query.fiscalPeriodId);
    const unit = typeof req.query.businessUnitId === 'string' && req.query.businessUnitId ? req.query.businessUnitId : null;
    const base = { status: { in: ['POSTED', 'REVERSED'] }, ...(unit ? { businessUnitId: unit } : {}) };
    const end = range ? { lte: range.end } : undefined;
    const [accounts, regular, adjust] = await Promise.all([
      // Akun nonaktif tetap ikut kalau masih punya jurnal, supaya neraca lajur tetap seimbang.
      prisma.chartOfAccount.findMany({ where: { OR: [{ isActive: true }, { journalLines: { some: {} } }], code: { not: { contains: '-' } } }, orderBy: { code: 'asc' } }),
      prisma.journalLine.groupBy({
        by: ['accountCode'],
        where: { journalEntry: { ...base, entryKind: { not: 'PENYESUAIAN' }, ...(end ? { entryDate: end } : {}) } },
        _sum: { debit: true, credit: true },
      }),
      prisma.journalLine.groupBy({
        by: ['accountCode'],
        where: { journalEntry: { ...base, entryKind: 'PENYESUAIAN', ...(range ? { entryDate: { gte: range.start, lte: range.end } } : {}) } },
        _sum: { debit: true, credit: true },
      }),
    ]);
    // Penyesuaian bulan sebelumnya sudah menjadi bagian saldo awal.
    const priorAdjust = range
      ? await prisma.journalLine.groupBy({
          by: ['accountCode'],
          where: { journalEntry: { ...base, entryKind: 'PENYESUAIAN', entryDate: { lt: range.start } } },
          _sum: { debit: true, credit: true },
        })
      : [];
    // Akun pendapatan dan beban dihitung sejak awal tahun buku (belum ada jurnal penutup tahunan, lihat TODO di atas).
    const year = range ? Number(range.code.replace(/^F[PY]-/, '').slice(0, 4)) : null;
    const yearStart = year ? new Date(`${year}-01-01T00:00:00+07:00`) : null;
    const [regularYear, priorAdjustYear] = yearStart
      ? await Promise.all([
          prisma.journalLine.groupBy({
            by: ['accountCode'],
            where: { journalEntry: { ...base, entryKind: { not: 'PENYESUAIAN' }, entryDate: { gte: yearStart, lte: range!.end } } },
            _sum: { debit: true, credit: true },
          }),
          prisma.journalLine.groupBy({
            by: ['accountCode'],
            where: { journalEntry: { ...base, entryKind: 'PENYESUAIAN', entryDate: { gte: yearStart, lt: range!.start } } },
            _sum: { debit: true, credit: true },
          }),
        ])
      : [regular, priorAdjust];
    const pick = (rows: typeof regular, code: string) => {
      const r = rows.find((x) => x.accountCode === code);
      return { d: toCents(r?._sum.debit ?? 0), c: toCents(r?._sum.credit ?? 0) };
    };
    const split = (net: bigint) => (net >= 0n ? { d: net, c: 0n } : { d: 0n, c: -net });

    const rows = accounts
      .map((a) => {
        const activity = a.type === 'REVENUE' || a.type === 'EXPENSE';
        const r = pick(activity ? regularYear : regular, a.code);
        const pa = pick(activity ? priorAdjustYear : priorAdjust, a.code);
        const adj = pick(adjust, a.code);
        const tb = split(r.d + pa.d - (r.c + pa.c));
        const adjusted = split(tb.d - tb.c + adj.d - adj.c);
        return {
          code: a.code,
          name: a.name,
          type: a.type,
          tbDebit: money(tb.d),
          tbCredit: money(tb.c),
          adjDebit: money(adj.d),
          adjCredit: money(adj.c),
          adjustedDebit: money(adjusted.d),
          adjustedCredit: money(adjusted.c),
          actDebit: activity ? money(adjusted.d) : 0,
          actCredit: activity ? money(adjusted.c) : 0,
          posDebit: activity ? 0 : money(adjusted.d),
          posCredit: activity ? 0 : money(adjusted.c),
        };
      })
      .filter((r) => r.tbDebit || r.tbCredit || r.adjDebit || r.adjCredit);

    type Col = 'tbDebit' | 'tbCredit' | 'adjDebit' | 'adjCredit' | 'adjustedDebit' | 'adjustedCredit' | 'actDebit' | 'actCredit' | 'posDebit' | 'posCredit';
    const cols: Col[] = ['tbDebit', 'tbCredit', 'adjDebit', 'adjCredit', 'adjustedDebit', 'adjustedCredit', 'actDebit', 'actCredit', 'posDebit', 'posCredit'];
    const totals = Object.fromEntries(cols.map((k) => [k, money(rows.reduce((s, r) => s + toCents(r[k]), 0n))])) as Record<Col, number>;
    // Surplus (kredit aktivitas > debit) menyeimbangkan kolom aktivitas di sisi debit dan kolom posisi di sisi kredit.
    const surplus = money(toCents(totals.actCredit) - toCents(totals.actDebit));
    res.json({
      success: true,
      data: {
        period: range ? { code: range.code, name: range.name } : null,
        rows,
        totals,
        surplus,
        balanced: {
          tb: totals.tbDebit === totals.tbCredit,
          adj: totals.adjDebit === totals.adjCredit,
          adjusted: totals.adjustedDebit === totals.adjustedCredit,
          final: toCents(totals.posDebit) === toCents(totals.posCredit) + toCents(surplus),
        },
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});
