import { Router } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma.js';
import { toCents, fromCents } from '../../shared/decimal.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';

/**
 * FIN-24: DRAUK (draft rencana anggaran keuangan) unit per tahun anggaran.
 * Bendahara mengimpor Excel format "Tabel Semula-Menjadi" yang dipakai PMO. Satu unit = satu dokumen
 * anggaran `DRAUK-<tahun>-<kode unit>` berstatus Disetujui, dan pos-posnya menjadi mata anggaran unit.
 * Nominal dihitung dari volume x harga satuan di file. Aplikasi tidak mengisi harga yang kosong:
 * pos tanpa harga tetap masuk dengan pagu 0 dan ditandai, supaya Bendahara melengkapinya.
 */
export const draukRouter = Router();

export const FUND_SOURCE_CODE = 'FS-BLOCK-GRANT';
export const DRAUK_ACTIVE_STATUSES = ['APPROVED', 'REVISED'];

// Nama unit di kolom unit file DRAUK, dipetakan ke kode unit bisnis di aplikasi.
const UNIT_ALIASES: Record<string, string> = {
  'IT SOLUTION': 'BU-ITS',
  IT: 'BU-ITS',
  ITS: 'BU-ITS',
  KLINIK: 'BU-KLINIK',
  'KLINIK PRATAMA': 'BU-KLINIK',
  MICE: 'BU-MICE',
  TCI: 'BU-TCI',
  'KEUANGAN DAN UMUM': 'PMO-MGMT',
  'KEUANGAN & UMUM': 'PMO-MGMT',
  'OPERASIONAL, MANAJEMEN, KEUANGAN & UMUM': 'PMO-MGMT',
};

export interface DraukLine {
  rowNumber: number;
  unitLabel: string;
  businessUnitId: string | null;
  activityCode: string;
  activityName: string;
  subActivity: string;
  description: string;
  kelompokPagu: string;
  fte: string;
  basCode: string;
  accountCode: string;
  accountName: string;
  vols: { vol: number; sat: string }[];
  totalVolume: number;
  unitPrice: number;
  semulaCents: bigint;
  menjadiCents: bigint;
  paguCents: bigint;
}

export interface ParsedDrauk {
  sheetName: string;
  hasUnitColumn: boolean;
  lines: DraukLine[];
  errors: { rowNumber: number; message: string }[];
}

function cellValue(v: ExcelJS.CellValue): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    if (v instanceof Date) return v;
    const o = v as any;
    if ('result' in o) return o.result ?? null;
    if ('formula' in o || 'sharedFormula' in o) return null;
    if ('richText' in o) return (o.richText as { text: string }[]).map((t) => t.text).join('');
    if ('text' in o) return o.text;
  }
  return v;
}
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const plain = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(plain)) return Number(plain);
  // Format Indonesia: titik pemisah ribuan, koma desimal.
  const s = plain.replace(/[^0-9,.-]/g, '').replace(/\./g, '').replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
const norm = (s: string) => s.toUpperCase().replace(/\s+/g, ' ').trim();

/** Membaca file Excel DRAUK. Kolom dicari dari judul kolom, bukan posisi tetap. */
export async function parseDraukXlsx(
  buf: Buffer,
  units: { id: string; code: string; name: string }[]
): Promise<ParsedDrauk> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch {
    throw new AppError(400, 'INVALID_FILE', 'File tidak bisa dibaca. Pastikan formatnya Excel (.xlsx).');
  }

  for (const ws of wb.worksheets) {
    let headerRow = 0;
    let headers: string[] = [];
    for (let r = 1; r <= Math.min(ws.rowCount, 15); r++) {
      const vals = (ws.getRow(r).values as ExcelJS.CellValue[]).map((v) => norm(text(cellValue(v))));
      if (vals.includes('DETIL') && vals.includes('KELOMPOK PAGU')) {
        headerRow = r;
        headers = vals;
        break;
      }
    }
    if (!headerRow) continue;

    const first = (name: string, from = 0) => headers.findIndex((h, i) => i >= from && h === name);
    const all = (name: string, from = 0, to = headers.length) =>
      headers.map((h, i) => (h === name && i >= from && i < to ? i : -1)).filter((i) => i >= 0);

    const semulaEnd = first('JUMLAH PAGU SEMULA');
    const col = {
      no: first('NO.'),
      kodeStandar: first('KODE STANDAR KEGIATAN'),
      standar: first('STANDAR KEGIATAN'),
      unit: headers.findIndex((h, i) => (h === 'PMO' || h === 'UNIT') && (semulaEnd < 0 || i < semulaEnd)),
      sub: first('SUB KEGIATAN UNIT'),
      fte: first('FTE'),
      detil: first('DETIL'),
      kelompok: first('KELOMPOK PAGU'),
      bas: first('BAS/AKUN'),
      coa: first('COA'),
      namaCoa: first('NAMA COA'),
      harga: first('HARGA SATUAN'),
      semula: semulaEnd,
      harga2: first('HARGA SATUAN 2'),
    };
    const vols = all('VOL', 0, semulaEnd < 0 ? headers.length : semulaEnd).slice(0, 4);
    const vols2 = all('VOL 2').slice(0, 4);
    if (col.no < 0 || col.detil < 0 || col.harga < 0 || vols.length === 0) {
      throw new AppError(
        400,
        'INVALID_DRAUK_FORMAT',
        `Sheet "${ws.name}" tidak sesuai format DRAUK. Kolom No., Detil, vol, dan Harga Satuan wajib ada.`
      );
    }

    const unitByAlias = (label: string) => {
      const key = norm(label);
      if (!key) return null;
      const code = UNIT_ALIASES[key];
      return (
        units.find((u) => u.code === code) ??
        units.find((u) => norm(u.code) === key || norm(u.name) === key) ??
        null
      );
    };

    const lines: DraukLine[] = [];
    const errors: ParsedDrauk['errors'] = [];
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const v = ws.getRow(r).values as ExcelJS.CellValue[];
      const get = (i: number) => (i >= 0 ? cellValue(v[i]) : null);
      const no = num(get(col.no));
      if (no === null || !Number.isInteger(no)) continue;

      const readVols = (idxs: number[]) =>
        idxs.map((i) => ({ vol: num(get(i)) ?? 1, sat: text(get(i + 1)) }));
      const semulaVols = readVols(vols);
      const totalVolume = semulaVols.reduce((p, x) => p * x.vol, 1);
      const harga = num(get(col.harga)) ?? 0;
      const cachedSemula = num(get(col.semula));
      const semulaCents = toCents(cachedSemula && cachedSemula > 0 ? cachedSemula : totalVolume * harga);

      const harga2 = col.harga2 >= 0 ? num(get(col.harga2)) : null;
      const menjadiVols = readVols(vols2);
      const menjadiCents =
        harga2 && harga2 > 0 ? toCents(menjadiVols.reduce((p, x) => p * x.vol, 1) * harga2) : 0n;

      const unitLabel = col.unit >= 0 ? text(get(col.unit)) : '';
      const unit = unitLabel ? unitByAlias(unitLabel) : null;
      if (unitLabel && !unit) errors.push({ rowNumber: r, message: `Unit "${unitLabel}" tidak dikenal.` });

      const coaDigits = text(get(col.coa)).replace(/\D/g, '');
      lines.push({
        rowNumber: r,
        unitLabel,
        businessUnitId: unit?.id ?? null,
        activityCode: text(get(col.kodeStandar)),
        activityName: text(get(col.standar)),
        subActivity: text(get(col.sub)),
        description: text(get(col.detil)) || text(get(col.sub)) || `Pos ${no}`,
        kelompokPagu: text(get(col.kelompok)),
        fte: text(get(col.fte)),
        basCode: text(get(col.bas)),
        accountCode: coaDigits.length >= 6 ? coaDigits : '',
        accountName: text(get(col.namaCoa)),
        vols: menjadiCents > 0n ? menjadiVols : semulaVols,
        totalVolume: menjadiCents > 0n ? menjadiVols.reduce((p, x) => p * x.vol, 1) : totalVolume,
        unitPrice: menjadiCents > 0n ? (harga2 as number) : harga,
        semulaCents,
        menjadiCents,
        paguCents: menjadiCents > 0n ? menjadiCents : semulaCents,
      });
    }
    return { sheetName: ws.name, hasUnitColumn: col.unit >= 0, lines, errors };
  }
  throw new AppError(
    400,
    'INVALID_DRAUK_FORMAT',
    'Tidak ditemukan tabel DRAUK di file ini. Gunakan format Tabel Semula-Menjadi yang punya kolom Detil dan Kelompok Pagu.'
  );
}

// ----------------------------------------------------------------------------
const importSchema = z.object({
  fileBase64: z.string().min(10, 'Pilih file DRAUK (.xlsx).'),
  fileName: z.string().trim().max(255).optional(),
  fiscalYear: z.number().int().min(2020).max(2100),
  // Dipakai untuk baris tanpa kolom unit, misalnya file DRAUK satu unit.
  businessUnitId: z.string().optional(),
});

type ImportInput = z.infer<typeof importSchema>;

async function buildImportPlan(input: ImportInput) {
  const units = await prisma.businessUnit.findMany({ select: { id: true, code: true, name: true } });
  const raw = input.fileBase64.includes(',') ? input.fileBase64.slice(input.fileBase64.indexOf(',') + 1) : input.fileBase64;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length === 0) throw new AppError(400, 'EMPTY_FILE', 'File DRAUK kosong.');
  const parsed = await parseDraukXlsx(buf, units);

  const fallback = input.businessUnitId ? units.find((u) => u.id === input.businessUnitId) : undefined;
  if (input.businessUnitId && !fallback) throw new AppError(404, 'UNIT_NOT_FOUND', 'Unit bisnis tidak ditemukan.');

  const errors = [...parsed.errors];
  for (const l of parsed.lines) {
    if (!l.businessUnitId && !l.unitLabel) {
      if (fallback) l.businessUnitId = fallback.id;
      else errors.push({ rowNumber: l.rowNumber, message: 'Kolom unit kosong. Pilih unit untuk file ini.' });
    }
  }

  const period = await prisma.fiscalPeriod.findUnique({ where: { code: `FY-${input.fiscalYear}` } });
  const existing = await prisma.budget.findMany({
    where: { isDrauk: true, fiscalPeriod: { code: `FY-${input.fiscalYear}` } },
    include: { _count: { select: { allocations: true } } },
  });

  const unitPlans = units
    .map((u) => {
      const lines = parsed.lines.filter((l) => l.businessUnitId === u.id);
      if (lines.length === 0) return null;
      const doc = existing.find((b) => b.businessUnitId === u.id);
      const inUse = Boolean(doc && (doc._count.allocations > 0 || toCents(doc.totalCommitted) > 0n || toCents(doc.totalActual) > 0n));
      return {
        businessUnitId: u.id,
        code: u.code,
        name: u.name,
        lines,
        lineCount: lines.length,
        pagu: Number(fromCents(lines.reduce((s, l) => s + l.paguCents, 0n))),
        zeroPaguLines: lines.filter((l) => l.paguCents === 0n).length,
        missingCoaLines: lines.filter((l) => !l.accountCode).length,
        existingDocNumber: doc?.docNumber ?? null,
        existingInUse: inUse,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return { parsed, errors, period, unitPlans, units };
}

const summarize = (plan: Awaited<ReturnType<typeof buildImportPlan>>, input: ImportInput) => ({
  fileName: input.fileName ?? null,
  fiscalYear: input.fiscalYear,
  sheetName: plan.parsed.sheetName,
  hasUnitColumn: plan.parsed.hasUnitColumn,
  periodReady: Boolean(plan.period && !plan.period.isClosed),
  totalLines: plan.parsed.lines.length,
  totalPagu: plan.unitPlans.reduce((s, u) => s + u.pagu, 0),
  units: plan.unitPlans.map(({ lines: _lines, ...rest }) => rest),
  errors: plan.errors.slice(0, 50),
  errorCount: plan.errors.length,
});

draukRouter.post('/preview', requirePermission('allocation:create'), async (req, res, next) => {
  try {
    const input = importSchema.parse(req.body);
    const plan = await buildImportPlan(input);
    res.json({ success: true, data: summarize(plan, input), meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

draukRouter.post('/import', requirePermission('allocation:create'), async (req, res, next) => {
  try {
    const input = importSchema.parse(req.body);
    const plan = await buildImportPlan(input);
    const user = req.user!;

    if (!plan.period) throw new AppError(404, 'PERIOD_NOT_FOUND', `Tahun buku FY-${input.fiscalYear} belum ada di master periode.`);
    if (plan.period.isClosed) throw new AppError(409, 'PERIOD_CLOSED', `Tahun buku FY-${input.fiscalYear} sudah ditutup.`);
    if (plan.errors.length > 0) {
      throw new AppError(400, 'DRAUK_ROW_ERRORS', `Ada ${plan.errors.length} baris yang belum bisa dibaca. Periksa pratinjau dulu.`);
    }
    if (plan.unitPlans.length === 0) throw new AppError(400, 'DRAUK_EMPTY', 'Tidak ada pos anggaran di file ini.');
    const blocked = plan.unitPlans.filter((u) => u.existingInUse);
    if (blocked.length > 0) {
      throw new AppError(
        409,
        'DRAUK_IN_USE',
        `DRAUK ${input.fiscalYear} untuk ${blocked.map((u) => u.name).join(', ')} sudah dipakai untuk alokasi atau pengajuan. Perubahan dilakukan lewat Revisi anggaran.`
      );
    }

    const costCenters = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    const results: { docNumber: string; unit: string; lines: number; pagu: number }[] = [];

    await prisma.$transaction(async (tx) => {
      const fundSource = await tx.fundSource.upsert({
        where: { code: FUND_SOURCE_CODE },
        update: {},
        create: {
          code: FUND_SOURCE_CODE,
          name: 'Dana Block Grant UT',
          type: 'BLOCK_GRANT',
          description: 'Dana block grant per triwulan, dibagi ke unit sesuai DRAUK (FIN-24).',
        },
      });

      for (const u of plan.unitPlans) {
        const cc = costCenters.find((c) => c.businessUnitId === u.businessUnitId);
        if (!cc) throw new AppError(409, 'COST_CENTER_MISSING', `${u.name} belum punya cost center. Tambahkan dulu di master.`);
        const docNumber = `DRAUK-${input.fiscalYear}-${u.code.replace(/^BU-/, '')}`;
        const pagu = fromCents(u.lines.reduce((s, l) => s + l.paguCents, 0n));

        // Dokumen lama yang belum dipakai diganti utuh oleh isi file baru.
        await tx.budget.deleteMany({ where: { docNumber } });
        const created = await tx.budget.create({
          data: {
            docNumber,
            title: `DRAUK ${input.fiscalYear} ${u.name}`,
            businessUnitId: u.businessUnitId,
            fiscalPeriodId: plan.period!.id,
            fundSourceId: fundSource.id,
            isDrauk: true,
            status: 'APPROVED',
            totalAllocated: pagu,
            totalCommitted: '0.00',
            totalActual: '0.00',
            notes: `Diimpor dari ${input.fileName ?? 'file DRAUK'} (sheet ${plan.parsed.sheetName}).`,
            isDemoData: false,
            createdById: user.userId,
            createdByName: user.fullName,
            approvedById: user.userId,
            approvedByName: user.fullName,
            approvedAt: new Date(),
            lines: {
              create: u.lines.map((l) => {
                const pagu = fromCents(l.paguCents);
                return {
                  costCenterId: cc.id,
                  accountCode: l.accountCode,
                  category: l.accountCode.startsWith('53') ? 'CAPEX' : 'OPEX',
                  description: l.description.slice(0, 500),
                  activityCode: l.activityCode || null,
                  activityName: l.activityName || null,
                  subActivity: l.subActivity || null,
                  detailDescription: [l.basCode && `BAS ${l.basCode}`, l.accountName].filter(Boolean).join(' · ') || null,
                  kelompokPagu: l.kelompokPagu || null,
                  fte: l.fte || null,
                  vol1: l.vols[0]?.vol ?? 1,
                  satuan1: l.vols[0]?.sat || null,
                  vol2: l.vols[1]?.vol ?? 1,
                  satuan2: l.vols[1]?.sat || null,
                  vol3: l.vols[2]?.vol ?? 1,
                  satuan3: l.vols[2]?.sat || null,
                  vol4: l.vols[3]?.vol ?? 1,
                  satuan4: l.vols[3]?.sat || null,
                  totalVolume: l.totalVolume,
                  unitPrice: fromCents(toCents(l.unitPrice)),
                  semulaAmount: fromCents(l.semulaCents),
                  menjadiAmount: pagu,
                  pergeseranAmount: fromCents(l.paguCents - l.semulaCents),
                  allocatedAmount: pagu,
                };
              }),
            },
          },
        });

        await recordAuditLog(
          {
            actorId: user.userId,
            actorName: user.fullName,
            actorRole: user.roleCode,
            action: 'DRAUK_IMPORTED',
            module: 'BUDGET',
            entityType: 'Budget',
            entityId: created.id,
            entityCode: docNumber,
            summary: `Mengimpor DRAUK ${input.fiscalYear} ${u.name}: ${u.lineCount} pos, pagu Rp ${Number(pagu).toLocaleString('id-ID')}`,
            afterData: { fileName: input.fileName ?? null, lines: u.lineCount, pagu, zeroPaguLines: u.zeroPaguLines },
            requestId: req.requestId,
          },
          tx as any
        );
        results.push({ docNumber, unit: u.name, lines: u.lineCount, pagu: Number(pagu) });
      }
    }, { timeout: 30000 });

    res.status(201).json({ success: true, data: { fiscalYear: input.fiscalYear, documents: results }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

type Db = Prisma.TransactionClient | typeof prisma;

/** DRAUK aktif semua unit untuk satu tahun anggaran. */
export function draukForYear(db: Db, fiscalYear: number) {
  return db.budget.findMany({
    where: { isDrauk: true, status: { in: DRAUK_ACTIVE_STATUSES }, fiscalPeriod: { code: `FY-${fiscalYear}` } },
    include: { businessUnit: { select: { id: true, code: true, name: true } }, allocations: true },
    orderBy: { businessUnit: { code: 'asc' } },
  });
}
