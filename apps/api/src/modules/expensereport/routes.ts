import { Router, type Request } from "express";
import ExcelJS from "exceljs";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../shared/prisma.js";
import { toCents, fromCents } from "../../shared/decimal.js";
import {
  AppError,
  requireAuth,
  requirePermission,
} from "../../middleware/auth.js";
import { draukForYear } from "../budget/drauk.js";
import { UNIT_STATUS } from "../budget/blockGrantAllocation.js";
import { CR_STATUS, lineFunds, unitFunds } from "../costrequest/flow.js";

/**
 * FIN-28 Riwayat dan Laporan Pengeluaran.
 * - Ringkasan: DRAUK tiap unit terhadap dana diterima, dipesan, komitmen, dan realisasi.
 * - Riwayat: pengajuan sampai pencatatan, dengan filter unit, periode, kategori, dan status.
 * Realisasi berasal dari pengajuan yang sudah dicatat Bendahara (status SELESAI), jadi angka di riwayat
 * dan ringkasan sama untuk periode yang sama.
 * Bendahara, GM PMO, dan Manager Keuangan melihat semua unit. User yang terikat unit hanya melihat unitnya.
 */
export const expenseReportRouter = Router();
expenseReportRouter.use(requireAuth);

const GLOBAL_ROLES = [
  "SUPER_ADMIN",
  "GM_PMO",
  "FINANCE_MANAGER",
  "BENDAHARA",
  "PROCUREMENT",
  "COST_CONTROL",
  "ACCOUNTING",
  "AUDITOR",
];
type User = NonNullable<Express.Request["user"]>;
type Db = Prisma.TransactionClient | typeof prisma;
const isUnitScoped = (u: User) =>
  Boolean(u.businessUnitId) && !GLOBAL_ROLES.includes(u.roleCode);
const money = (c: bigint) => Number(fromCents(c));
const pct = (part: bigint, whole: bigint) =>
  whole > 0n ? Number((part * 10000n) / whole) / 100 : 0;

/** Kelompok status untuk filter. Kode status mentah juga diterima. */
const STATUS_GROUPS: Record<string, string[]> = {
  PROSES: [
    CR_STATUS.DIAJUKAN,
    CR_STATUS.DISETUJUI_UNIT,
    CR_STATUS.MENUNGGU_CC,
    CR_STATUS.MENUNGGU_GM,
    CR_STATUS.MENUNGGU_BENDAHARA,
  ],
  SELESAI: [CR_STATUS.SELESAI],
  DITOLAK: [CR_STATUS.DITOLAK],
  DIKEMBALIKAN: [CR_STATUS.DIKEMBALIKAN],
  DRAFT: [CR_STATUS.DRAFT],
};

function yearParam(raw: unknown) {
  const y = Number(raw ?? new Date().getFullYear());
  if (!Number.isInteger(y) || y < 2000 || y > 2100)
    throw new AppError(400, "INVALID_YEAR", "Tahun anggaran tidak valid.");
  return y;
}
function dateParam(raw: unknown, end = false) {
  if (typeof raw !== "string" || !raw) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw))
    throw new AppError(400, "INVALID_DATE", "Format tanggal harus YYYY-MM-DD.");
  return new Date(`${raw}T${end ? "23:59:59.999" : "00:00:00.000"}+07:00`);
}

// -------------------------------------------------------------
// Ringkasan DRAUK terhadap realisasi
// -------------------------------------------------------------
async function buildSummary(
  db: Db,
  user: User,
  fiscalYear: number,
  unitFilter?: string,
) {
  let drauks = await draukForYear(db, fiscalYear);
  if (isUnitScoped(user))
    drauks = drauks.filter((d) => d.businessUnitId === user.businessUnitId);
  else if (unitFilter)
    drauks = drauks.filter((d) => d.businessUnitId === unitFilter);

  const units = await Promise.all(
    drauks.map(async (d) => {
      const lines = await db.budgetLine.findMany({
        where: { budgetId: d.id },
        orderBy: { description: "asc" },
      });
      const funds = await unitFunds(db, d.id);
      const lf = await lineFunds(
        db,
        lines.map((l) => l.id),
      );
      const pagu = toCents(d.totalAllocated);
      const committed = toCents(d.totalCommitted);
      const actual = toCents(d.totalActual);
      const unchecked = d.allocations
        .filter((a) => a.unitStatus !== UNIT_STATUS.DITERIMA)
        .reduce((s, a) => s + toCents(a.amount), 0n);
      return {
        budgetId: d.id,
        docNumber: d.docNumber,
        businessUnit: d.businessUnit,
        pagu: money(pagu),
        received: money(funds.released),
        receivedUnchecked: money(unchecked),
        reserved: money(funds.reserved),
        committed: money(committed),
        actual: money(actual),
        remainingPagu: money(pagu - committed - actual - funds.reserved),
        availableFunds: money(funds.available),
        actualPct: pct(actual, pagu),
        lines: lines.map((l) => {
          const f = lf.get(l.id)!;
          const lc = toCents(l.committedAmount);
          const la = toCents(l.actualAmount);
          return {
            id: l.id,
            description: l.description,
            accountCode: l.accountCode,
            pagu: money(f.pagu),
            reserved: money(f.reserved),
            committed: money(lc),
            actual: money(la),
            remaining: money(f.available),
            actualPct: pct(la, f.pagu),
          };
        }),
      };
    }),
  );
  const sum = (
    k:
      | "pagu"
      | "received"
      | "receivedUnchecked"
      | "reserved"
      | "committed"
      | "actual"
      | "remainingPagu"
      | "availableFunds",
  ) => units.reduce((s, u) => s + toCents(u[k]), 0n);
  const totalPagu = sum("pagu");
  return {
    fiscalYear,
    units,
    totals: {
      pagu: money(totalPagu),
      received: money(sum("received")),
      receivedUnchecked: money(sum("receivedUnchecked")),
      reserved: money(sum("reserved")),
      committed: money(sum("committed")),
      actual: money(sum("actual")),
      remainingPagu: money(sum("remainingPagu")),
      availableFunds: money(sum("availableFunds")),
      actualPct: pct(sum("actual"), totalPagu),
    },
  };
}

// -------------------------------------------------------------
// Riwayat pengeluaran
// -------------------------------------------------------------
interface HistoryQuery {
  fiscalYear: number;
  businessUnitId?: string;
  from?: Date;
  to?: Date;
  costType?: "FIXED" | "VARIABLE";
  statuses?: string[];
}

function parseHistoryQuery(q: Request["query"]): HistoryQuery {
  const costType =
    q.costType === "FIXED" || q.costType === "VARIABLE"
      ? q.costType
      : undefined;
  let statuses: string[] | undefined;
  if (typeof q.status === "string" && q.status) {
    statuses = q.status.split(",").flatMap((s) => STATUS_GROUPS[s] ?? [s]);
  }
  return {
    fiscalYear: yearParam(q.fiscalYear),
    businessUnitId:
      typeof q.businessUnitId === "string" && q.businessUnitId
        ? q.businessUnitId
        : undefined,
    from: dateParam(q.from),
    to: dateParam(q.to, true),
    costType,
    statuses,
  };
}

async function buildHistory(db: Db, user: User, q: HistoryQuery) {
  const where: Prisma.CostRequestWhereInput = {
    budget: { fiscalPeriod: { code: `FY-${q.fiscalYear}` } },
  };
  if (isUnitScoped(user)) where.businessUnitId = user.businessUnitId!;
  else if (q.businessUnitId) where.businessUnitId = q.businessUnitId;
  if (q.statuses) where.status = { in: q.statuses };
  if (q.costType) where.items = { some: { costType: q.costType } };

  const rows = await db.costRequest.findMany({
    where,
    include: {
      businessUnit: { select: { id: true, code: true, name: true } },
      items: { select: { costType: true, totalAmount: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: 2000,
  });

  // Tanggal acuan: tanggal dicatat untuk yang selesai, tanggal diajukan atau dibuat untuk yang lain.
  const dated = rows
    .map((r) => ({
      r,
      date:
        r.status === CR_STATUS.SELESAI && r.completedAt
          ? r.completedAt
          : (r.submittedAt ?? r.createdAt),
    }))
    .filter(
      ({ date }) => (!q.from || date >= q.from) && (!q.to || date <= q.to),
    )
    .sort((a, b) => b.date.getTime() - a.date.getTime());

  const data = dated.map(({ r, date }) => {
    const types = new Set(r.items.map((i) => i.costType));
    return {
      id: r.id,
      docNumber: r.docNumber,
      title: r.title,
      businessUnit: r.businessUnit,
      costType: types.size === 1 ? [...types][0] : "CAMPURAN",
      status: r.status,
      date: date.toISOString(),
      totalAmount: Number(r.totalAmount),
      estimatedAmount: Number(r.estimatedAmount),
      completedRef: r.completedRef,
      createdByName: r.createdByName,
    };
  });
  const totalCents = dated.reduce((s, { r }) => s + toCents(r.totalAmount), 0n);
  const actualCents = dated
    .filter(({ r }) => r.status === CR_STATUS.SELESAI)
    .reduce((s, { r }) => s + toCents(r.totalAmount), 0n);
  return {
    rows: data,
    totals: {
      count: data.length,
      amount: money(totalCents),
      actual: money(actualCents),
    },
  };
}

// -------------------------------------------------------------
// Rute
// -------------------------------------------------------------
expenseReportRouter.get(
  "/summary",
  requirePermission("expense:view"),
  async (req, res, next) => {
    try {
      const unit =
        typeof req.query.businessUnitId === "string"
          ? req.query.businessUnitId
          : undefined;
      const data = await buildSummary(
        prisma,
        req.user!,
        yearParam(req.query.fiscalYear),
        unit,
      );
      res.json({ success: true, data, meta: { requestId: req.requestId } });
    } catch (err) {
      next(err);
    }
  },
);

expenseReportRouter.get(
  "/history",
  requirePermission("expense:view"),
  async (req, res, next) => {
    try {
      const data = await buildHistory(
        prisma,
        req.user!,
        parseHistoryQuery(req.query),
      );
      res.json({ success: true, data, meta: { requestId: req.requestId } });
    } catch (err) {
      next(err);
    }
  },
);

/** Excel berisi ringkasan dan riwayat dengan filter yang sama (usulan, format menunggu konfirmasi FIN-28). */
expenseReportRouter.get(
  "/export",
  requirePermission("expense:export"),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const q = parseHistoryQuery(req.query);
      const [summary, history] = await Promise.all([
        buildSummary(prisma, user, q.fiscalYear, q.businessUnitId),
        buildHistory(prisma, user, q),
      ]);

      const wb = new ExcelJS.Workbook();
      wb.creator = "PMO Finance";
      const rupiah = "#,##0";
      const head = (ws: ExcelJS.Worksheet) => {
        ws.getRow(1).font = { bold: true };
        ws.getRow(1).fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FFE8EEF7" },
        };
        ws.views = [{ state: "frozen", ySplit: 1 }];
      };

      const s = wb.addWorksheet("Ringkasan DRAUK");
      s.columns = [
        { header: "Unit", key: "unit", width: 34 },
        { header: "Dokumen", key: "doc", width: 20 },
        { header: "Pos", key: "pos", width: 40 },
        {
          header: "Pagu DRAUK",
          key: "pagu",
          width: 18,
          style: { numFmt: rupiah },
        },
        {
          header: "Dana diterima",
          key: "received",
          width: 18,
          style: { numFmt: rupiah },
        },
        {
          header: "Dipesan",
          key: "reserved",
          width: 16,
          style: { numFmt: rupiah },
        },
        {
          header: "Komitmen",
          key: "committed",
          width: 16,
          style: { numFmt: rupiah },
        },
        {
          header: "Realisasi",
          key: "actual",
          width: 16,
          style: { numFmt: rupiah },
        },
        {
          header: "Sisa pagu",
          key: "remaining",
          width: 18,
          style: { numFmt: rupiah },
        },
        { header: "Realisasi (%)", key: "pct", width: 13 },
      ];
      head(s);
      for (const u of summary.units) {
        const r = s.addRow({
          unit: u.businessUnit.name,
          doc: u.docNumber,
          pos: "Total unit",
          pagu: u.pagu,
          received: u.received,
          reserved: u.reserved,
          committed: u.committed,
          actual: u.actual,
          remaining: u.remainingPagu,
          pct: u.actualPct,
        });
        r.font = { bold: true };
        for (const l of u.lines) {
          s.addRow({
            unit: "",
            doc: "",
            pos: l.description,
            pagu: l.pagu,
            reserved: l.reserved,
            committed: l.committed,
            actual: l.actual,
            remaining: l.remaining,
            pct: l.actualPct,
          });
        }
      }
      const t = summary.totals;
      s.addRow({
        unit: "TOTAL",
        pagu: t.pagu,
        received: t.received,
        reserved: t.reserved,
        committed: t.committed,
        actual: t.actual,
        remaining: t.remainingPagu,
        pct: t.actualPct,
      }).font = { bold: true };

      const h = wb.addWorksheet("Riwayat Pengeluaran");
      h.columns = [
        { header: "Tanggal", key: "date", width: 13 },
        { header: "Nomor", key: "doc", width: 16 },
        { header: "Unit", key: "unit", width: 30 },
        { header: "Judul", key: "title", width: 40 },
        { header: "Kategori", key: "type", width: 14 },
        { header: "Status", key: "status", width: 20 },
        { header: "Total", key: "total", width: 16, style: { numFmt: rupiah } },
        { header: "Bukti", key: "ref", width: 18 },
      ];
      head(h);
      const TYPE: Record<string, string> = {
        FIXED: "Fixed Cost",
        VARIABLE: "Variable Cost",
        CAMPURAN: "Campuran",
      };
      for (const r of history.rows) {
        h.addRow({
          date: r.date.slice(0, 10),
          doc: r.docNumber,
          unit: r.businessUnit.name,
          title: r.title,
          type: TYPE[r.costType],
          status: r.status,
          total: r.totalAmount,
          ref: r.completedRef ?? "",
        });
      }
      h.addRow({
        title: "Total realisasi (Selesai)",
        total: history.totals.actual,
      }).font = { bold: true };

      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="laporan-pengeluaran-${q.fiscalYear}.xlsx"`,
      );
      res.send(buf);
    } catch (err) {
      next(err);
    }
  },
);
