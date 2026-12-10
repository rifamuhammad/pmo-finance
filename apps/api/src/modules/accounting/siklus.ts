/**
 * FIN-58 Siklus akuntansi bulanan dengan kaidah UT (bagan akun UT, ISAK 335).
 * Jurnal penyesuaian, neraca lajur, dan tutup buku bulanan dengan daftar cek dan persetujuan.
 *
 * Alur tutup buku: Akuntansi membuat penyesuaian lalu menandainya selesai, Akuntansi mengajukan tutup buku
 * (bulan LOCKED, jurnal baru ditolak), Manager Keuangan menyetujui (CLOSED) atau mengembalikan (OPEN).
 * TODO: konfirmasi apakah GM PMO ikut menyetujui. Jurnal penutup tahunan menunggu keputusan akun block grant.
 */
import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { createOrGetBalancedJournal, monthPeriodFor } from '../../shared/accounting-engine.js';
import { AppError, requireAuth, requirePermission } from '../../middleware/auth.js';
import { periodRange } from '../../shared/periodFilter.js';
import { CR_STATUS } from '../costrequest/flow.js';
import { outstandingPph } from '../costrequest/bukuPajak.js';

export const siklusRouter = Router();
siklusRouter.use(requireAuth);

type User = NonNullable<Express.Request['user']>;
const has = (u: User, p: string) => u.permissions.includes('*') || u.permissions.includes(p);
const canView = (u: User) => has(u, 'accounting:view') || has(u, 'report:view');
const APPROVER_ROLES = ['FINANCE_MANAGER', 'SUPER_ADMIN'];
const SHIFT = 7 * 3600 * 1000;
const money = (c: bigint) => Number(fromCents(c));

function requireView(req: Express.Request) {
  if (!canView(req.user!)) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk membuka siklus akuntansi.');
}

export const ADJUSTMENT_TYPES = {
  AKRUAL: 'Akrual (beban atau pendapatan yang belum dicatat)',
  DIBAYAR_DIMUKA: 'Beban dibayar di muka yang sudah terpakai',
  PENYUSUTAN: 'Penyusutan aset tetap',
  KOREKSI: 'Koreksi kesalahan pencatatan',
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

/** Daftar cek tutup buku satu bulan. Yang wajib harus lolos sebelum diajukan, peringatan hanya diingatkan. */
async function checklist(p: Month): Promise<Check[]> {
  const { start, end } = monthRange(p);
  const checks: Check[] = [];

  const prev = await prisma.fiscalPeriod.findUnique({ where: { code: prevCode(p.code) } });
  checks.push({
    key: 'bulan_sebelumnya',
    label: 'Bulan sebelumnya sudah ditutup',
    ok: !prev || prev.status === 'CLOSED',
    required: true,
    detail: !prev ? 'Tidak ada bulan sebelumnya di tahun buku ini.' : prev.status === 'CLOSED' ? `${prev.name} sudah ditutup.` : `${prev.name} ${prev.status === 'LOCKED' ? (prev.closeSubmittedAt ? 'masih menunggu persetujuan' : 'dikunci tetapi belum diajukan tutup buku') : 'masih terbuka'}. Tutup buku dilakukan berurutan.`,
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
    detail: unpaid ? `${unpaid} pengadaan disahkan sampai akhir bulan ini tetapi belum dibayar. Pertimbangkan jurnal akrual.` : 'Tidak ada pembayaran yang tertunda.',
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

  checks.push({
    key: 'penyesuaian',
    label: 'Jurnal penyesuaian sudah selesai',
    ok: Boolean(p.adjustmentsDoneAt),
    required: true,
    detail: p.adjustmentsDoneAt ? `Ditandai selesai oleh ${p.adjustmentsDoneByName}.` : 'Akuntansi membuat penyesuaian (akrual, dibayar di muka, penyusutan, koreksi) lalu menandainya selesai, walaupun tidak ada penyesuaian.',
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

/** Dikunci lewat cara lama (status LOCKED tanpa pengajuan tutup buku), misalnya data awal. Bisa langsung diajukan. */
const legacyLock = (p: Month) => p.status === 'LOCKED' && !p.closeSubmittedAt;
const editable = (p: Month) => p.status === 'OPEN' || legacyLock(p);

function serializeMonth(p: Month, user: User, extra: Record<string, unknown> = {}) {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    startDate: p.startDate,
    endDate: p.endDate,
    status: p.status,
    legacyLock: legacyLock(p),
    adjustmentsDoneAt: p.adjustmentsDoneAt,
    adjustmentsDoneByName: p.adjustmentsDoneByName,
    closeSubmittedAt: p.closeSubmittedAt,
    closeSubmittedByName: p.closeSubmittedByName,
    closeApprovedByName: p.closeApprovedByName,
    closedAt: p.closedAt,
    closeNote: p.closeNote,
    can: {
      adjust: p.status === 'OPEN' && !p.adjustmentsDoneAt && has(user, 'accounting:post'),
      markAdjustments: editable(p) && has(user, 'accounting:post'),
      submit: editable(p) && has(user, 'accounting:post'),
      decide: p.status === 'LOCKED' && Boolean(p.closeSubmittedAt) && APPROVER_ROLES.includes(user.roleCode) && p.closeSubmittedById !== user.userId,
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
    const counts = await prisma.journalEntry.groupBy({
      by: ['fiscalPeriodId', 'entryKind'],
      where: { fiscalPeriodId: { in: months.map((m) => m.id) }, status: { in: ['POSTED', 'REVERSED'] } },
      _count: { _all: true },
    });
    const count = (id: string, kind?: string) => counts.filter((c) => c.fiscalPeriodId === id && (!kind || c.entryKind === kind)).reduce((s, c) => s + c._count._all, 0);
    res.json({
      success: true,
      data: months.map((m) => serializeMonth(m, req.user!, { journals: count(m.id), adjustments: count(m.id, 'PENYESUAIAN') })),
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

siklusRouter.get('/bulan/:id', async (req, res, next) => {
  try {
    requireView(req);
    const p = await loadMonth(req.params.id);
    const adjustments = await prisma.journalEntry.findMany({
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
        adjustments: adjustments.map((j) => ({
          id: j.id,
          journalNumber: j.journalNumber,
          entryDate: j.entryDate,
          adjustmentType: j.adjustmentType,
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

// ---------------------------------------------------------------- Penyesuaian
const adjustmentSchema = z.object({
  adjustmentType: z.enum(Object.keys(ADJUSTMENT_TYPES) as [keyof typeof ADJUSTMENT_TYPES]),
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal tidak valid.'),
  businessUnitId: z.string().uuid('Pilih unit.'),
  description: z.string().trim().min(10, 'Tulis keterangan penyesuaian, minimal 10 karakter.').max(300),
  lines: z
    .array(
      z.object({
        accountCode: z.string().min(3),
        description: z.string().trim().max(200).optional(),
        debit: z.number().min(0),
        credit: z.number().min(0),
      })
    )
    .min(2, 'Penyesuaian minimal dua baris: satu debit dan satu kredit.'),
});

siklusRouter.post('/bulan/:id/penyesuaian', requirePermission('accounting:post'), async (req, res, next) => {
  try {
    const user = req.user!;
    const p = await loadMonth(req.params.id);
    const body = adjustmentSchema.parse(req.body);
    if (p.status !== 'OPEN') throw new AppError(409, 'PERIOD_NOT_OPEN', `${p.name} sedang ditutup atau sudah ditutup. Penyesuaian tidak bisa ditambah.`);
    if (p.adjustmentsDoneAt) throw new AppError(409, 'ADJUSTMENTS_DONE', 'Penyesuaian bulan ini sudah ditandai selesai. Batalkan tandanya dulu untuk menambah penyesuaian.');
    const entryDate = new Date(`${body.entryDate}T12:00:00+07:00`);
    const month = await monthPeriodFor(prisma, entryDate);
    if (month?.id !== p.id) throw new AppError(400, 'DATE_OUTSIDE_PERIOD', `Tanggal penyesuaian harus di dalam ${p.name}.`);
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
          description: `Penyesuaian ${p.name}: ${body.description}`,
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
          action: 'ADJUSTMENT_POSTED',
          module: 'ACCOUNTING',
          entityType: 'JournalEntry',
          entityId: j.id,
          entityCode: j.journalNumber,
          summary: `Jurnal penyesuaian ${j.journalNumber} (${body.adjustmentType}) untuk ${p.name}`,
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

siklusRouter.post('/bulan/:id/penyesuaian-selesai', requirePermission('accounting:post'), async (req, res, next) => {
  try {
    const user = req.user!;
    const p = await loadMonth(req.params.id);
    const { done } = z.object({ done: z.boolean() }).parse(req.body);
    if (!editable(p)) throw new AppError(409, 'PERIOD_NOT_OPEN', `${p.name} sedang ditutup atau sudah ditutup.`);
    const updated = await prisma.fiscalPeriod.update({
      where: { id: p.id },
      data: done ? { adjustmentsDoneAt: new Date(), adjustmentsDoneByName: user.fullName } : { adjustmentsDoneAt: null, adjustmentsDoneByName: null },
    });
    await audit(user, req.requestId, p, done ? 'ADJUSTMENTS_DONE' : 'ADJUSTMENTS_REOPENED', done ? `Penyesuaian ${p.name} ditandai selesai` : `Tanda selesai penyesuaian ${p.name} dibatalkan`);
    res.json({ success: true, data: serializeMonth(updated, user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- Tutup buku
siklusRouter.post('/bulan/:id/ajukan', requirePermission('accounting:post'), async (req, res, next) => {
  try {
    const user = req.user!;
    const p = await loadMonth(req.params.id);
    if (!editable(p)) throw new AppError(409, 'PERIOD_NOT_OPEN', `${p.name} sudah diajukan atau sudah ditutup.`);
    const failed = (await checklist(p)).filter((c) => c.required && !c.ok);
    if (failed.length) throw new AppError(409, 'CHECKLIST_NOT_MET', `Belum bisa diajukan: ${failed.map((c) => c.label.toLowerCase()).join('; ')}.`, failed);
    const guarded = await prisma.fiscalPeriod.updateMany({
      where: { id: p.id, status: p.status, closeSubmittedAt: null },
      data: { status: 'LOCKED', closeSubmittedAt: new Date(), closeSubmittedById: user.userId, closeSubmittedByName: user.fullName, closeNote: null },
    });
    if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Periode ini baru saja diubah orang lain. Muat ulang halaman.');
    await audit(user, req.requestId, p, 'PERIOD_CLOSE_SUBMITTED', `Tutup buku ${p.name} diajukan. Jurnal baru di bulan ini ditolak sampai diputuskan.`);
    res.json({ success: true, data: serializeMonth(await loadMonth(p.id), user), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

const decisionSchema = z.object({ note: z.string().trim().max(1000).optional() });

for (const kind of ['setujui', 'kembalikan'] as const) {
  siklusRouter.post(`/bulan/:id/${kind}`, async (req, res, next) => {
    try {
      const user = req.user!;
      const p = await loadMonth(req.params.id);
      const { note } = decisionSchema.parse(req.body ?? {});
      if (!APPROVER_ROLES.includes(user.roleCode)) throw new AppError(403, 'FORBIDDEN_ROLE', 'Tutup buku disetujui oleh Manager Keuangan.');
      if (p.status !== 'LOCKED' || !p.closeSubmittedAt) throw new AppError(409, 'INVALID_STATE', `${p.name} belum diajukan untuk ditutup.`);
      if (p.closeSubmittedById === user.userId && process.env.ALLOW_SELF_APPROVAL !== 'true') {
        throw new AppError(403, 'SEPARATION_OF_DUTIES_VIOLATION', 'Yang mengajukan tutup buku tidak boleh menyetujuinya sendiri.');
      }
      if (kind === 'kembalikan' && (!note || note.length < 5)) throw new AppError(400, 'NOTE_REQUIRED', 'Tulis apa yang perlu diperbaiki, minimal 5 karakter.');
      const data =
        kind === 'setujui'
          ? { status: 'CLOSED', isClosed: true, closedAt: new Date(), closedById: user.userId, closeApprovedByName: user.fullName, closeNote: note || null }
          : { status: 'OPEN', closeSubmittedAt: null, closeSubmittedById: null, closeSubmittedByName: null, adjustmentsDoneAt: null, adjustmentsDoneByName: null, closeNote: note! };
      const guarded = await prisma.fiscalPeriod.updateMany({ where: { id: p.id, status: 'LOCKED' }, data });
      if (guarded.count !== 1) throw new AppError(409, 'INVALID_STATE', 'Periode ini baru saja diubah orang lain. Muat ulang halaman.');
      await audit(user, req.requestId, p, kind === 'setujui' ? 'PERIOD_CLOSED' : 'PERIOD_CLOSE_RETURNED', kind === 'setujui' ? `Tutup buku ${p.name} disetujui` : `Tutup buku ${p.name} dikembalikan: ${note}`);
      res.json({ success: true, data: serializeMonth(await loadMonth(p.id), user), meta: { requestId: req.requestId } });
    } catch (err) {
      next(err);
    }
  });
}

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
      prisma.chartOfAccount.findMany({ where: { isActive: true, code: { not: { contains: '-' } } }, orderBy: { code: 'asc' } }),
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
