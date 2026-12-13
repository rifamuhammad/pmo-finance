import { Router } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requirePermission } from '../../middleware/auth.js';
import { isUnitScopedRole } from '../master/syncRoles.js';
import { isTargetMonthLocked, loadRevenueUnits } from './revenue-target.js';

/**
 * Upload Target Pendapatan dari Excel RAB (lanjutan FIN-29).
 *
 * Keputusan Nafis (13 Desember 2026):
 * - GM PMO mengisi target lewat upload Excel, bukan input satu per satu.
 * - Satu baris Excel = satu rincian pendapatan, terikat ke Kode Layanan di master Tarif Layanan.
 *   Akun COA diambil dari master layanan, bukan dari isian Excel.
 * - Kolom: Kode Unit, Kode Layanan, Rincian Pendapatan, Harga Satuan, Target Setahun, Jan s.d. Des. Tanpa Jenis, Volume, Satuan.
 * - Semua target dari RAB masuk Eksternal. Target Internal UT tidak diubah oleh upload.
 * - Kode unit di Excel PMO-ITS, PMO-TCI, PMO-MICE, PMO-KLINIK. Di sistem BU-*, dipetakan saat upload.
 * - Bulan berjalan dan bulan lalu tetap terkunci: nilai bulan itu di file diabaikan.
 *
 * Alur: POST /upload/preview (baca dan cek, tidak menyimpan), POST /upload (simpan), GET /details (rincian per Akun COA),
 * GET /template (unduh template kosong berisi Tarif Layanan dari master).
 */
export const revenueTargetUploadRouter = Router();

const SHEET_NAME = 'Target Pendapatan';
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTH_ALIASES: string[][] = [
  ['jan', 'januari'], ['feb', 'februari'], ['mar', 'maret'], ['apr', 'april'], ['mei'], ['jun', 'juni'],
  ['jul', 'juli'], ['agu', 'agt', 'ags', 'agustus'], ['sep', 'september'], ['okt', 'oktober'], ['nov', 'november'], ['des', 'desember'],
];
const MAX_ROWS = 2000;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const round2 = (n: number) => Math.round(n * 100) / 100;
const sum = (a: number[]) => round2(a.reduce((s, x) => s + x, 0));

// ---------------------------------------------------------------------------------------------
// Membaca Excel
// ---------------------------------------------------------------------------------------------

export interface UploadIssue {
  row: number | null;
  message: string;
}

export interface ParsedTargetRow {
  row: number;
  unitCode: string;
  sku: string;
  description: string;
  unitPrice: number | null;
  annualTarget: number;
  months: number[];
  note: string | null;
}

const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Nilai mentah sel: hasil rumus kalau ada, teks dari rich text, tanggal apa adanya. */
function cellRaw(cell: ExcelJS.Cell): unknown {
  const v = cell.value as unknown;
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('formula' in o || 'sharedFormula' in o) return o.result === undefined ? { formulaWithoutResult: true } : o.result;
    if ('richText' in o && Array.isArray(o.richText)) return (o.richText as Array<{ text: string }>).map((t) => t.text).join('');
    if ('text' in o) return o.text;
    if ('error' in o) return null;
  }
  return v;
}

function cellText(cell: ExcelJS.Cell): string {
  const v = cellRaw(cell);
  if (v === null || (typeof v === 'object' && v !== null && 'formulaWithoutResult' in v)) return '';
  return String(v).trim();
}

/** Angka dari sel. Teks seperti "Rp 1.500.000" atau "1.500.000,50" ikut dibaca. Kosong = null. */
export function parseAmount(raw: unknown): number | null | 'INVALID' | 'FORMULA' {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object' && raw !== null && 'formulaWithoutResult' in raw) return 'FORMULA';
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 'INVALID';
  let s = String(raw).trim().replace(/^rp\.?/i, '').replace(/\s/g, '');
  if (s === '' || s === '-') return null;
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-');
  s = s.replace(/[()-]/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^\d+,\d+$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return 'INVALID';
  const n = Number(s);
  return neg ? -n : n;
}

/** PMO-ITS, BU-ITS, ITS → BU-ITS. */
export function toSystemUnitCode(raw: string): string {
  const s = raw.trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return '';
  if (s.startsWith('PMO-')) return `BU-${s.slice(4)}`;
  if (s.startsWith('BU-')) return s;
  return `BU-${s}`;
}
export const toTemplateUnitCode = (code: string) => (code.startsWith('BU-') ? `PMO-${code.slice(3)}` : code);

export async function parseTargetWorkbook(buf: Buffer): Promise<{ year: number | null; rows: ParsedTargetRow[]; errors: UploadIssue[] }> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    throw new AppError(400, 'INVALID_FILE', 'File tidak bisa dibaca. Gunakan file Excel .xlsx dari template Target Pendapatan.');
  }
  const errors: UploadIssue[] = [];

  // Sheet "Target Pendapatan"; kalau namanya diubah, sheet pertama yang punya kolom Kode Layanan.
  const findHeader = (ws: ExcelJS.Worksheet) => {
    for (let r = 1; r <= Math.min(ws.rowCount, 30); r++) {
      const row = ws.getRow(r);
      for (let c = 1; c <= Math.min(row.cellCount, 60); c++) if (norm(cellText(row.getCell(c))) === 'kodelayanan') return r;
    }
    return 0;
  };
  let ws = wb.worksheets.find((w) => norm(w.name) === norm(SHEET_NAME));
  if (!ws || !findHeader(ws)) ws = wb.worksheets.find((w) => findHeader(w) > 0);
  if (!ws) throw new AppError(400, 'TEMPLATE_NOT_RECOGNIZED', `Sheet "${SHEET_NAME}" dengan kolom Kode Layanan tidak ditemukan. Gunakan template Target Pendapatan.`);
  const headerRow = findHeader(ws);

  // Tahun Anggaran: sel di kanan label "Tahun Anggaran" di atas header.
  let year: number | null = null;
  for (let r = 1; r < headerRow && year === null; r++) {
    const row = ws.getRow(r);
    for (let c = 1; c <= Math.min(row.cellCount, 30); c++) {
      if (norm(cellText(row.getCell(c))).startsWith('tahunanggaran')) {
        for (let k = c + 1; k <= c + 3; k++) {
          const n = parseAmount(cellRaw(row.getCell(k)));
          if (typeof n === 'number') { year = Math.trunc(n); break; }
        }
        break;
      }
    }
  }

  // Kolom berdasarkan judul, jadi urutan kolom boleh berubah.
  const col: Record<string, number> = {};
  const hdr = ws.getRow(headerRow);
  for (let c = 1; c <= hdr.cellCount; c++) {
    const h = norm(cellText(hdr.getCell(c)));
    if (!h) continue;
    const key =
      h === 'kodeunit' || h === 'unit' ? 'unit'
      : h === 'kodelayanan' || h === 'sku' ? 'sku'
      : h.startsWith('rincianpendapatan') || h === 'rincian' ? 'description'
      : h.startsWith('hargasatuan') ? 'unitPrice'
      : h.startsWith('targetsetahun') || h === 'targettahunan' ? 'annual'
      : h.startsWith('keterangan') ? 'note'
      : (() => { const m = MONTH_ALIASES.findIndex((a) => a.includes(h)); return m >= 0 ? `m${m + 1}` : ''; })();
    if (key && !(key in col)) col[key] = c;
  }
  const missing = [
    ['unit', 'Kode Unit'], ['sku', 'Kode Layanan'], ['description', 'Rincian Pendapatan'], ['annual', 'Target Setahun'],
    ...MONTH_LABELS.map((l, i) => [`m${i + 1}`, l]),
  ].filter(([k]) => !(k in col)).map(([, l]) => l);
  if (missing.length) {
    throw new AppError(400, 'TEMPLATE_COLUMNS_MISSING', `Kolom berikut tidak ditemukan di sheet "${ws.name}": ${missing.join(', ')}. Gunakan template Target Pendapatan.`);
  }

  const rows: ParsedTargetRow[] = [];
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const unitText = cellText(row.getCell(col.unit));
    const sku = cellText(row.getCell(col.sku)).toUpperCase();
    const description = cellText(row.getCell(col.description));
    // Berhenti di baris kosong pertama (kolom utama kosong semua).
    if (!unitText && !sku && !description) break;
    if (rows.length >= MAX_ROWS) {
      errors.push({ row: r, message: `Maksimal ${MAX_ROWS} baris rincian per upload.` });
      break;
    }
    const amount = (c: number | undefined, label: string, required = false): number | null => {
      if (!c) return null;
      const v = parseAmount(cellRaw(row.getCell(c)));
      if (v === 'FORMULA') { errors.push({ row: r, message: `${label} berisi rumus tanpa hasil. Simpan ulang file di Excel lalu upload lagi.` }); return null; }
      if (v === 'INVALID') { errors.push({ row: r, message: `${label} bukan angka.` }); return null; }
      if (v !== null && v < 0) { errors.push({ row: r, message: `${label} tidak boleh negatif.` }); return null; }
      if (v === null && required) { errors.push({ row: r, message: `${label} wajib diisi.` }); return null; }
      return v === null ? null : round2(v);
    };
    const months = MONTH_LABELS.map((l, i) => amount(col[`m${i + 1}`], `Bulan ${l}`) ?? 0);
    const annual = amount(col.annual, 'Target Setahun', true);
    const note = col.note ? cellText(row.getCell(col.note)) : '';
    rows.push({
      row: r,
      unitCode: unitText,
      sku,
      description,
      unitPrice: amount(col.unitPrice, 'Harga Satuan'),
      annualTarget: annual ?? 0,
      months,
      note: note ? note.slice(0, 500) : null,
    });
  }
  return { year, rows, errors };
}

// ---------------------------------------------------------------------------------------------
// Cek terhadap master dan susun pratinjau
// ---------------------------------------------------------------------------------------------

interface ResolvedRow extends ParsedTargetRow {
  businessUnitId: string;
  systemUnitCode: string;
  productServiceId: string;
  serviceName: string;
  accountCode: string;
  accountName: string;
}

interface TreeItem { description: string; unitPrice: number | null; annualTarget: number; months: number[]; note: string | null; row?: number }
interface TreeService { sku: string; name: string; annualTarget: number; months: number[]; items: TreeItem[] }
interface TreeAccount { code: string; name: string; annualTarget: number; months: number[]; services: TreeService[] }
export interface TreeUnit { id: string; code: string; templateCode: string; name: string; annualTarget: number; months: number[]; itemCount: number; accounts: TreeAccount[] }

type TreeInput = {
  businessUnitId: string; serviceSku: string; serviceName: string; accountCode: string; accountName: string;
  description: string; unitPrice: number | null; annualTarget: number; months: number[]; note: string | null; row?: number;
};

/** Unit > Akun COA > Layanan > Rincian. Urutan unit mengikuti master, akun dan layanan urut kode. */
export function buildTree(units: Array<{ id: string; code: string; name: string }>, items: TreeInput[]): TreeUnit[] {
  const add = (a: number[], b: number[]) => a.forEach((_, i) => (a[i] = round2(a[i] + b[i])));
  const out: TreeUnit[] = [];
  for (const u of units) {
    const mine = items.filter((x) => x.businessUnitId === u.id);
    if (!mine.length) continue;
    const unit: TreeUnit = { id: u.id, code: u.code, templateCode: toTemplateUnitCode(u.code), name: u.name, annualTarget: 0, months: Array(12).fill(0), itemCount: mine.length, accounts: [] };
    for (const x of mine) {
      let acc = unit.accounts.find((a) => a.code === x.accountCode);
      if (!acc) unit.accounts.push((acc = { code: x.accountCode, name: x.accountName, annualTarget: 0, months: Array(12).fill(0), services: [] }));
      let svc = acc.services.find((s) => s.sku === x.serviceSku);
      if (!svc) acc.services.push((svc = { sku: x.serviceSku, name: x.serviceName, annualTarget: 0, months: Array(12).fill(0), items: [] }));
      svc.items.push({ description: x.description, unitPrice: x.unitPrice, annualTarget: x.annualTarget, months: x.months, note: x.note, ...(x.row ? { row: x.row } : {}) });
      for (const t of [svc, acc, unit]) { t.annualTarget = round2(t.annualTarget + x.annualTarget); add(t.months, x.months); }
    }
    unit.accounts.sort((a, b) => a.code.localeCompare(b.code));
    for (const a of unit.accounts) a.services.sort((p, q) => p.sku.localeCompare(q.sku));
    out.push(unit);
  }
  return out;
}

async function accountNames(codes: string[]): Promise<Map<string, string>> {
  const coa = await prisma.chartOfAccount.findMany({ where: { code: { in: [...new Set(codes)] } }, select: { code: true, name: true } });
  return new Map(coa.map((c) => [c.code, c.name]));
}

async function checkUpload(buf: Buffer, requestedYear?: number) {
  const parsed = await parseTargetWorkbook(buf);
  const errors = [...parsed.errors];
  const warnings: UploadIssue[] = [];

  const year = parsed.year ?? requestedYear ?? null;
  if (!year || year < 2020 || year > 2035) {
    throw new AppError(400, 'INVALID_YEAR', 'Tahun Anggaran di file tidak terbaca. Isi sel di kanan "Tahun Anggaran" dengan tahun, misalnya 2027.');
  }
  if (parsed.year && requestedYear && parsed.year !== requestedYear) {
    warnings.push({ row: null, message: `Tahun di file ${parsed.year}, berbeda dengan tahun yang dipilih di layar (${requestedYear}). Yang dipakai tahun di file.` });
  }
  if (!parsed.rows.length) errors.push({ row: null, message: 'Tidak ada baris rincian di file.' });

  const units = await loadRevenueUnits();
  const unitByCode = new Map(units.map((u) => [u.code, u]));
  const skus = [...new Set(parsed.rows.map((r) => r.sku).filter(Boolean))];
  const services = await prisma.productService.findMany({
    where: { sku: { in: skus } },
    select: { id: true, sku: true, name: true, isActive: true, businessUnitId: true, revenueAccountCode: true },
  });
  const svcBySku = new Map(services.map((s) => [s.sku.toUpperCase(), s]));
  const coaName = await accountNames(services.map((s) => s.revenueAccountCode));

  const resolved: ResolvedRow[] = [];
  for (const r of parsed.rows) {
    const rowErrors: string[] = [];
    const sysCode = toSystemUnitCode(r.unitCode);
    const unit = unitByCode.get(sysCode);
    if (!r.unitCode) rowErrors.push('Kode Unit kosong.');
    else if (!unit) rowErrors.push(`Kode Unit ${r.unitCode} tidak dikenal. Pakai ${units.map((u) => toTemplateUnitCode(u.code)).join(', ')}.`);
    const svc = r.sku ? svcBySku.get(r.sku) : undefined;
    if (!r.sku) rowErrors.push('Kode Layanan kosong.');
    else if (!svc) rowErrors.push(`Kode Layanan ${r.sku} tidak ada di master Tarif Layanan.`);
    else if (!svc.isActive) rowErrors.push(`Layanan ${r.sku} sudah nonaktif di master Tarif Layanan.`);
    else if (unit && svc.businessUnitId !== unit.id) {
      const owner = units.find((u) => u.id === svc.businessUnitId);
      rowErrors.push(`Layanan ${r.sku} milik ${owner ? toTemplateUnitCode(owner.code) : 'unit lain'}, bukan ${r.unitCode}.`);
    }
    const monthsTotal = sum(r.months);
    if (Math.abs(monthsTotal - r.annualTarget) >= 1) {
      rowErrors.push(`Jumlah Jan s.d. Des (${monthsTotal.toLocaleString('id-ID')}) tidak sama dengan Target Setahun (${r.annualTarget.toLocaleString('id-ID')}).`);
    }
    if (r.annualTarget === 0 && monthsTotal === 0) warnings.push({ row: r.row, message: 'Target rincian ini 0.' });
    for (const m of rowErrors) errors.push({ row: r.row, message: m });
    if (rowErrors.length || !unit || !svc) continue;
    resolved.push({
      ...r,
      description: r.description || svc.name,
      businessUnitId: unit.id,
      systemUnitCode: unit.code,
      productServiceId: svc.id,
      serviceName: svc.name,
      accountCode: svc.revenueAccountCode,
      accountName: coaName.get(svc.revenueAccountCode) ?? '',
    });
  }

  const tree = buildTree(units, resolved.map((r) => ({ ...r, serviceSku: r.sku })));

  // Bulan terkunci: target unit di bulan itu tidak berubah, beri tahu kalau nilai di file berbeda.
  const lockedMonths = Array.from({ length: 12 }, (_, i) => i + 1).filter((m) => isTargetMonthLocked(year, m));
  if (lockedMonths.length === 12) {
    errors.push({ row: null, message: `Semua bulan di tahun ${year} sudah berjalan atau lewat. Target tidak bisa diubah lagi.` });
  } else if (lockedMonths.length && tree.length) {
    const existing = await prisma.revenueTarget.findMany({
      where: { year, revenueType: 'EKSTERNAL', month: { in: lockedMonths }, businessUnitId: { in: tree.map((u) => u.id) } },
    });
    for (const u of tree) {
      const diff = lockedMonths.filter((m) => {
        const cur = Number(existing.find((e) => e.businessUnitId === u.id && e.month === m)?.amount ?? 0);
        return Math.abs(cur - u.months[m - 1]) >= 1;
      });
      if (diff.length) {
        warnings.push({ row: null, message: `${u.templateCode}: bulan ${diff.map((m) => MONTH_LABELS[m - 1]).join(', ')} sudah terkunci. Nilai di file untuk bulan itu tidak dipakai, target tetap seperti sebelumnya.` });
      }
    }
  }

  const replaced = tree.length
    ? await prisma.revenueTargetDetail.groupBy({ by: ['businessUnitId'], where: { year, businessUnitId: { in: tree.map((u) => u.id) } }, _count: { _all: true } })
    : [];
  for (const g of replaced) {
    const u = tree.find((t) => t.id === g.businessUnitId)!;
    warnings.push({ row: null, message: `${u.templateCode} sudah punya ${g._count._all} rincian target ${year}. Rincian lama diganti isi file ini.` });
  }

  return {
    year,
    lockedMonths,
    rowCount: parsed.rows.length,
    validCount: resolved.length,
    errors: errors.sort((a, b) => (a.row ?? 0) - (b.row ?? 0)),
    warnings,
    canSave: errors.length === 0 && resolved.length > 0,
    totals: { annualTarget: sum(tree.map((u) => u.annualTarget)), months: Array.from({ length: 12 }, (_, i) => sum(tree.map((u) => u.months[i]))) },
    units: tree,
    resolved,
  };
}

const uploadSchema = z.object({
  fileBase64: z.string().min(1, 'Pilih file Excel terlebih dahulu.'),
  fileName: z.string().max(200).optional(),
  year: z.coerce.number().int().min(2020).max(2035).optional(),
});

function decodeFile(b64: string): Buffer {
  const clean = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
  const buf = Buffer.from(clean, 'base64');
  if (!buf.length) throw new AppError(400, 'EMPTY_FILE', 'File kosong.');
  if (buf.length > MAX_FILE_BYTES) throw new AppError(400, 'FILE_TOO_LARGE', 'File terlalu besar, maksimal 3 MB.');
  return buf;
}

revenueTargetUploadRouter.post('/upload/preview', requirePermission('revenuetarget:create'), async (req, res, next) => {
  try {
    const body = uploadSchema.parse(req.body);
    const { resolved: _r, ...preview } = await checkUpload(decodeFile(body.fileBase64), body.year);
    res.json({ success: true, data: { ...preview, fileName: body.fileName ?? null }, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err);
  }
});

revenueTargetUploadRouter.post('/upload', requirePermission('revenuetarget:create'), async (req, res, next) => {
  try {
    const body = uploadSchema.parse(req.body);
    const fileName = body.fileName?.trim().slice(0, 200) || 'target-pendapatan.xlsx';
    const check = await checkUpload(decodeFile(body.fileBase64), body.year);
    if (!check.canSave) {
      throw new AppError(400, 'TARGET_UPLOAD_INVALID', 'File masih punya kesalahan. Perbaiki lalu upload lagi.', { errors: check.errors });
    }
    const { year, lockedMonths } = check;
    const openMonths = Array.from({ length: 12 }, (_, i) => i + 1).filter((m) => !lockedMonths.includes(m));
    const userId = req.user!.userId;

    await prisma.$transaction(async (tx) => {
      for (const unit of check.units) {
        const before = await tx.revenueTarget.findMany({ where: { businessUnitId: unit.id, year, revenueType: 'EKSTERNAL' } });
        const oldDetailCount = await tx.revenueTargetDetail.count({ where: { businessUnitId: unit.id, year } });
        await tx.revenueTargetDetail.deleteMany({ where: { businessUnitId: unit.id, year } });
        const rows = check.resolved.filter((r) => r.businessUnitId === unit.id);
        await tx.revenueTargetDetail.createMany({
          data: rows.map((r, i) => ({
            businessUnitId: unit.id,
            year,
            productServiceId: r.productServiceId,
            serviceSku: r.sku,
            serviceName: r.serviceName,
            accountCode: r.accountCode,
            accountName: r.accountName,
            description: r.description.slice(0, 500),
            unitPrice: r.unitPrice,
            annualTarget: r.annualTarget,
            monthlyAmounts: r.months,
            note: r.note,
            sortOrder: i + 1,
            sourceFileName: fileName,
            createdById: userId,
          })),
        });
        for (const month of openMonths) {
          const amount = unit.months[month - 1];
          await tx.revenueTarget.upsert({
            where: { businessUnitId_year_month_revenueType: { businessUnitId: unit.id, year, month, revenueType: 'EKSTERNAL' } },
            update: { amount, updatedById: userId },
            create: { businessUnitId: unit.id, year, month, revenueType: 'EKSTERNAL', amount, createdById: userId, updatedById: userId },
          });
        }
        await recordAuditLog(
          {
            actorId: userId,
            actorName: req.user!.fullName,
            actorRole: req.user!.roleCode,
            action: 'REVENUE_TARGET_UPLOAD',
            module: 'REVENUE',
            entityType: 'RevenueTarget',
            entityId: `${unit.code}-${year}`,
            entityCode: `${unit.code}-${year}`,
            summary: `Upload target pendapatan ${unit.code} tahun ${year} dari ${fileName}: ${rows.length} rincian, total Rp ${unit.annualTarget.toLocaleString('id-ID')}`,
            beforeData: { detailCount: oldDetailCount, eksternal: Object.fromEntries(before.map((b) => [b.month, Number(b.amount)])) },
            afterData: { detailCount: rows.length, eksternal: Object.fromEntries(openMonths.map((m) => [m, unit.months[m - 1]])), lockedMonths },
            requestId: req.requestId,
          },
          tx as typeof prisma
        );
      }
    });

    res.json({
      success: true,
      data: { year, units: check.units.map((u) => ({ code: u.code, itemCount: u.itemCount, annualTarget: u.annualTarget })), lockedMonths },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------------------------
// Rincian per Akun COA
// ---------------------------------------------------------------------------------------------

revenueTargetUploadRouter.get('/details', requirePermission('revenuetarget:view'), async (req, res, next) => {
  try {
    const year = Number(req.query.year);
    if (!Number.isInteger(year) || year < 2020 || year > 2035) throw new AppError(400, 'INVALID_YEAR', 'Tahun harus antara 2020 dan 2035.');
    let onlyUnitId: string | undefined;
    if (isUnitScopedRole(req.user!.roleCode)) {
      if (!req.user!.businessUnitId) throw new AppError(403, 'UNIT_REQUIRED', 'Akun Anda belum terhubung ke unit.');
      onlyUnitId = req.user!.businessUnitId;
    }
    const [units, rows] = await Promise.all([
      loadRevenueUnits(),
      prisma.revenueTargetDetail.findMany({
        where: { year, ...(onlyUnitId ? { businessUnitId: onlyUnitId } : {}) },
        orderBy: [{ businessUnitId: 'asc' }, { sortOrder: 'asc' }],
      }),
    ]);
    const lastUpload = new Map<string, { fileName: string | null; at: string }>();
    for (const r of rows) {
      const prev = lastUpload.get(r.businessUnitId);
      if (!prev || r.createdAt.toISOString() > prev.at) lastUpload.set(r.businessUnitId, { fileName: r.sourceFileName, at: r.createdAt.toISOString() });
    }
    const tree = buildTree(
      units,
      rows.map((r) => ({
        businessUnitId: r.businessUnitId,
        serviceSku: r.serviceSku,
        serviceName: r.serviceName,
        accountCode: r.accountCode,
        accountName: r.accountName,
        description: r.description,
        unitPrice: r.unitPrice === null ? null : Number(r.unitPrice),
        annualTarget: Number(r.annualTarget),
        months: (Array.isArray(r.monthlyAmounts) ? (r.monthlyAmounts as unknown[]) : []).map((v) => Number(v) || 0).concat(Array(12).fill(0)).slice(0, 12),
        note: r.note,
      }))
    ).map((u) => ({ ...u, lastUpload: lastUpload.get(u.id) ?? null }));
    res.json({
      success: true,
      data: {
        year,
        units: tree,
        totals: { annualTarget: sum(tree.map((u) => u.annualTarget)), months: Array.from({ length: 12 }, (_, i) => sum(tree.map((u) => u.months[i]))) },
      },
      meta: { requestId: req.requestId },
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------------------------
// Template kosong
// ---------------------------------------------------------------------------------------------

export async function buildTargetTemplate(year: number): Promise<Buffer> {
  const units = await loadRevenueUnits();
  const services = await prisma.productService.findMany({
    where: { isActive: true, businessUnitId: { in: units.map((u) => u.id) } },
    select: { sku: true, name: true, category: true, unit: true, unitPrice: true, revenueAccountCode: true, businessUnitId: true },
  });
  const coaName = await accountNames(services.map((s) => s.revenueAccountCode));
  const unitIdx = new Map(units.map((u, i) => [u.id, i]));
  const unitCode = new Map(units.map((u) => [u.id, toTemplateUnitCode(u.code)]));
  services.sort((a, b) => (unitIdx.get(a.businessUnitId)! - unitIdx.get(b.businessUnitId)!) || a.revenueAccountCode.localeCompare(b.revenueAccountCode) || a.sku.localeCompare(b.sku));

  const wb = new ExcelJS.Workbook();
  wb.creator = 'PMO Finance';
  const NAVY = 'FF034693', NAVY_D = 'FF0B2144', YELLOW = 'FFFFF7D6', AUTO = 'FFF1F5F9';
  const thin = { style: 'thin' as const, color: { argb: 'FFD1D5DB' } };
  const border = { top: thin, left: thin, bottom: thin, right: thin };
  const fill = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
  const head = (ws: ExcelJS.Worksheet, r: number, labels: string[], colorFor: (i: number) => string = () => NAVY_D) =>
    labels.forEach((h, i) => {
      const c = ws.getCell(r, i + 1);
      c.value = h;
      c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      c.fill = fill(colorFor(i));
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      c.border = border;
    });
  const colL = (n: number) => { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

  const P = wb.addWorksheet('Petunjuk', { views: [{ showGridLines: false }] });
  const S = wb.addWorksheet(SHEET_NAME, { views: [{ state: 'frozen', xSplit: 3, ySplit: 5, showGridLines: false }] });
  const T = wb.addWorksheet('Tarif Layanan', { views: [{ state: 'frozen', ySplit: 1 }] });
  const D = wb.addWorksheet('Daftar');

  P.getColumn(1).width = 4;
  P.getColumn(2).width = 115;
  const lines: Array<[string, string]> = [
    ['TEMPLATE TARGET PENDAPATAN (RAB PENDAPATAN)', 'title'],
    ['Diupload GM PMO di menu Target Pendapatan. Satu file boleh berisi satu unit atau semua unit.', 'sub'],
    ['', ''],
    ['Cara mengisi sheet "Target Pendapatan"', 'h'],
    ['1. Isi Tahun Anggaran di sel C3.', ''],
    ['2. Satu baris = satu rincian pendapatan. Jangan merge sel dan jangan menyisipkan baris judul di tengah tabel.', ''],
    [`3. Kode Unit: ${units.map((u) => toTemplateUnitCode(u.code)).join(', ')}.`, ''],
    ['4. Kode Layanan: pilih dari sheet "Tarif Layanan". Nama Layanan, Akun COA, dan Nama Akun COA terisi otomatis (kolom abu-abu).', ''],
    ['5. Rincian Pendapatan: uraian dari RAB. Satu layanan boleh punya beberapa rincian.', ''],
    ['6. Harga Satuan: harga dasar di RAB, sebagai informasi. Boleh berbeda dari tarif master.', ''],
    ['7. Target Setahun: nilai rincian di RAB untuk satu tahun.', ''],
    ['8. Jan s.d. Des: pembagian Target Setahun ke tiap bulan, angka saja tanpa "Rp". Bulan tanpa target boleh dikosongkan.', ''],
    ['9. Cek: OK bila jumlah Jan s.d. Des = Target Setahun dan layanan milik unit yang sama. Selain OK perlu diperbaiki.', ''],
    ['10. Semua target di file ini dianggap pendapatan Eksternal.', ''],
    ['', ''],
    ['Yang dilakukan sistem saat upload', 'h'],
    ['• Hanya sheet "Target Pendapatan" yang dibaca, sampai baris kosong pertama.', ''],
    ['• Akun COA diambil dari master Tarif Layanan, bukan dari isian Excel.', ''],
    ['• Pratinjau ditampilkan sebelum disimpan. File yang masih punya kesalahan tidak bisa disimpan.', ''],
    ['• Rincian lama unit yang ada di file diganti. Unit yang tidak ada di file tidak berubah.', ''],
    ['• Target bulan berjalan dan bulan yang sudah lewat tidak diubah (terkunci).', ''],
  ];
  lines.forEach(([t, k], i) => {
    const c = P.getCell(i + 2, 2);
    c.value = t;
    c.alignment = { wrapText: true, vertical: 'top' };
    if (k === 'title') c.font = { bold: true, size: 15, color: { argb: NAVY_D } };
    else if (k === 'sub') c.font = { italic: true, color: { argb: 'FF6B7280' } };
    else if (k === 'h') c.font = { bold: true, size: 12, color: { argb: NAVY } };
  });

  head(T, 1, ['Kode Unit', 'Kode Layanan', 'Kategori', 'Nama Layanan', 'Satuan', 'Tarif', 'Akun COA', 'Nama Akun COA']);
  [12, 16, 24, 55, 16, 15, 15, 48].forEach((w, i) => (T.getColumn(i + 1).width = w));
  services.forEach((s, i) => {
    [unitCode.get(s.businessUnitId), s.sku, s.category, s.name, s.unit, Number(s.unitPrice), s.revenueAccountCode, coaName.get(s.revenueAccountCode) ?? ''].forEach((v, j) => {
      const cell = T.getCell(i + 2, j + 1);
      cell.value = v ?? '';
      cell.border = border;
      if (j === 5) cell.numFmt = '#,##0';
      if (j === 6) cell.numFmt = '@';
    });
  });
  const TL = services.length + 1;
  T.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(TL, 2), column: 8 } };
  const tr = (c: string) => `'Tarif Layanan'!$${c}$2:$${c}$${TL + 100}`;

  S.getCell('B1').value = 'TARGET PENDAPATAN PER RINCIAN';
  S.getCell('B1').font = { bold: true, size: 14, color: { argb: NAVY_D } };
  S.getCell('B3').value = 'Tahun Anggaran';
  S.getCell('B3').font = { bold: true };
  const yc = S.getCell('C3');
  yc.value = year;
  yc.fill = fill(YELLOW);
  yc.border = border;
  yc.font = { bold: true };
  yc.alignment = { horizontal: 'left' };
  S.getCell('E3').value = 'Kolom putih diisi. Kolom abu-abu otomatis.';
  S.getCell('E3').font = { italic: true, color: { argb: 'FF6B7280' } };
  const headers = ['No', 'Kode Unit', 'Kode Layanan', 'Nama Layanan', 'Akun COA', 'Nama Akun COA', 'Rincian Pendapatan', 'Harga Satuan', 'Target Setahun', ...MONTH_LABELS, 'Jumlah Bulan', 'Cek', 'Keterangan'];
  const C = Object.fromEntries(headers.map((h, i) => [h, i + 1])) as Record<string, number>;
  const L = (h: string) => colL(C[h]);
  head(S, 5, headers, (i) => (i + 1 >= C.Jan && i + 1 <= C.Des ? NAVY : NAVY_D));
  S.getRow(5).height = 30;
  const widths: Record<string, number> = { No: 5, 'Kode Unit': 12, 'Kode Layanan': 15, 'Nama Layanan': 34, 'Akun COA': 14, 'Nama Akun COA': 30, 'Rincian Pendapatan': 42, 'Harga Satuan': 15, 'Target Setahun': 17, 'Jumlah Bulan': 17, Cek: 12, Keterangan: 40 };
  headers.forEach((h, i) => (S.getColumn(i + 1).width = widths[h] ?? 14));
  const FIRST = 6, LAST = FIRST + 299;
  for (let R = FIRST; R <= LAST; R++) {
    const k = `${L('Kode Layanan')}${R}`;
    const look = (c: string) => `IFERROR(INDEX(${tr(c)},MATCH(${k},${tr('B')},0)),"")`;
    S.getCell(R, C['Nama Layanan']).value = { formula: `IF(${k}="","",IFERROR(INDEX(${tr('D')},MATCH(${k},${tr('B')},0)),"LAYANAN?"))` } as ExcelJS.CellFormulaValue;
    S.getCell(R, C['Akun COA']).value = { formula: `IF(${k}="","",${look('G')})` } as ExcelJS.CellFormulaValue;
    S.getCell(R, C['Nama Akun COA']).value = { formula: `IF(${k}="","",${look('H')})` } as ExcelJS.CellFormulaValue;
    S.getCell(R, C['Jumlah Bulan']).value = { formula: `IF(${k}="","",SUM(${L('Jan')}${R}:${L('Des')}${R}))` } as ExcelJS.CellFormulaValue;
    S.getCell(R, C.Cek).value = {
      formula: `IF(${k}="","",IF(${look('A')}="","LAYANAN?",IF(${look('A')}<>${L('Kode Unit')}${R},"UNIT SALAH",IF(ABS(SUM(${L('Jan')}${R}:${L('Des')}${R})-N(${L('Target Setahun')}${R}))<1,"OK","BEDA"))))`,
    } as ExcelJS.CellFormulaValue;
    S.getCell(R, C['Kode Unit']).dataValidation = { type: 'list', allowBlank: true, formulae: [`Daftar!$A$2:$A$${units.length + 1}`], showErrorMessage: true, error: 'Pilih kode unit dari daftar.' };
    S.getCell(R, C['Kode Layanan']).dataValidation = { type: 'list', allowBlank: true, formulae: [tr('B')], showErrorMessage: true, error: 'Pilih kode layanan dari sheet Tarif Layanan.' };
    for (let c = C['Harga Satuan']; c <= C.Des; c++) {
      S.getCell(R, c).dataValidation = { type: 'decimal', operator: 'greaterThanOrEqual', formulae: [0], allowBlank: true, showErrorMessage: true, error: 'Isi angka 0 atau lebih.' };
    }
    for (let c = 1; c <= headers.length; c++) {
      const cell = S.getCell(R, c);
      cell.border = border;
      if (c >= C['Harga Satuan'] && c <= C['Jumlah Bulan']) cell.numFmt = '#,##0';
      if ([C['Nama Layanan'], C['Akun COA'], C['Nama Akun COA'], C['Jumlah Bulan'], C.Cek].includes(c)) cell.fill = fill(AUTO);
    }
    S.getCell(R, C.Cek).alignment = { horizontal: 'center' };
  }

  D.getRow(1).values = ['Kode Unit', 'Nama Unit'];
  D.getRow(1).font = { bold: true };
  units.forEach((u, i) => {
    D.getCell(i + 2, 1).value = toTemplateUnitCode(u.code);
    D.getCell(i + 2, 2).value = u.name;
  });
  D.getColumn(1).width = 14;
  D.getColumn(2).width = 50;

  wb.views = [{ x: 0, y: 0, width: 10000, height: 20000, firstSheet: 0, activeTab: 1, visibility: 'visible' }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

revenueTargetUploadRouter.get('/template', requirePermission('revenuetarget:create'), async (req, res, next) => {
  try {
    const year = req.query.year ? Number(req.query.year) : new Date().getFullYear() + 1;
    if (!Number.isInteger(year) || year < 2020 || year > 2035) throw new AppError(400, 'INVALID_YEAR', 'Tahun harus antara 2020 dan 2035.');
    const buf = await buildTargetTemplate(year);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Template Target Pendapatan ${year}.xlsx"`);
    res.send(buf);
  } catch (err) {
    next(err);
  }
});
