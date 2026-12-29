import 'dotenv/config';
import { requireDemoDatabase } from './seeds/require-demo-db.js';
import { PrismaClient, Prisma } from '@prisma/client';

/**
 * Target Pendapatan DEMO untuk satu tahun (default 2026), supaya Capaian di Dashboard Penerimaan
 * punya pembanding saat uji. Hanya menyentuh target tahun itu: data lain tidak dihapus.
 *
 * Bentuknya sama dengan hasil upload Excel RAB: rincian per layanan (RevenueTargetDetail) dan
 * target per unit per bulan = jumlah rincian. Target satu angka, tidak dipisah Eksternal dan Internal UT.
 * Baris target lama yang masih dipecah per jenis untuk tahun itu ikut dibersihkan.
 * Bulan berjalan dan bulan lalu tetap terkunci di aplikasi; skrip ini menulis langsung ke database.
 *
 * Jalankan: npm run db:seed:target-demo            (tahun 2026)
 *           npm run db:seed:target-demo -- 2027    (tahun lain)
 */
const prisma = new PrismaClient();

/** Volume per bulan per layanan (kode SKU Tarif Layanan). Layanan yang tidak ada di master dilewati. */
const DEMO_PLAN: Record<string, Array<{ sku: string; volume: number; note: string }>> = {
  'BU-TCI': [
    { sku: 'TCI-PKR-01', volume: 4, note: 'DEMO: 4 peserta Pekerti per bulan' },
    { sku: 'TCI-LSP-01', volume: 6, note: 'DEMO: 6 asesi LSP per bulan' },
    { sku: 'SRV-DKL-002', volume: 1, note: 'DEMO: 1 paket kursus publik per bulan' },
  ],
  'BU-ITS': [
    { sku: 'SRV-ITS-001', volume: 1, note: 'DEMO: 1 lisensi per bulan' },
    { sku: 'SRV-KNS-001', volume: 1, note: 'DEMO: 1 proyek konsultansi per bulan' },
  ],
  'BU-MICE': [
    { sku: 'SRV-MICE-002', volume: 60, note: 'DEMO: 60 kamar-malam per bulan' },
    { sku: 'MICE-UTCC-02', volume: 2, note: 'DEMO: 2 sewa UTCC 4 jam per bulan' },
    { sku: 'MICE-RNG-W1L2', volume: 10, note: 'DEMO: 10 sesi ruang sidang per bulan' },
  ],
  'BU-KLINIK': [
    { sku: 'SRV-KLN-002', volume: 80, note: 'DEMO: 80 pasien konsultasi per bulan' },
    { sku: 'SRV-KLN-001', volume: 20, note: 'DEMO: 20 paket MCU per bulan' },
  ],
};
const SOURCE = 'seed-target-demo';
/** Sama dengan TARGET_TYPE di apps/api/src/modules/revenue/revenue-target.ts. */
const TARGET_TYPE = 'TOTAL';

async function main() {
  requireDemoDatabase();
  const year = Number(process.argv[2] ?? 2026);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error(`Tahun tidak valid: ${process.argv[2]}`);

  const gm = await prisma.user.findFirst({ where: { roleCode: 'GM_PMO', isActive: true }, select: { id: true } });
  if (!gm) throw new Error('User GM PMO belum ada. Jalankan npm run db:seed dulu.');

  for (const [unitCode, plan] of Object.entries(DEMO_PLAN)) {
    const unit = await prisma.businessUnit.findUnique({ where: { code: unitCode }, select: { id: true } });
    if (!unit) {
      console.warn(`Lewati ${unitCode}: unit tidak ditemukan.`);
      continue;
    }
    const services = await prisma.productService.findMany({
      where: { businessUnitId: unit.id, sku: { in: plan.map((p) => p.sku) } },
      select: { id: true, sku: true, name: true, unitPrice: true, revenueAccountCode: true },
    });
    const coa = await prisma.chartOfAccount.findMany({
      where: { code: { in: services.map((s) => s.revenueAccountCode).filter((c): c is string => !!c) } },
      select: { code: true, name: true },
    });
    const coaName = new Map(coa.map((c) => [c.code, c.name]));

    const details: Prisma.RevenueTargetDetailCreateManyInput[] = [];
    let monthlyTarget = 0;
    plan.forEach((p, i) => {
      const svc = services.find((s) => s.sku === p.sku);
      if (!svc || !svc.revenueAccountCode) {
        console.warn(`Lewati ${unitCode} ${p.sku}: tidak ada di Tarif Layanan atau tanpa akun COA.`);
        return;
      }
      const perMonth = Math.round(Number(svc.unitPrice) * p.volume);
      monthlyTarget += perMonth;
      details.push({
        businessUnitId: unit.id,
        year,
        productServiceId: svc.id,
        serviceSku: svc.sku,
        serviceName: svc.name,
        accountCode: svc.revenueAccountCode,
        accountName: coaName.get(svc.revenueAccountCode) ?? svc.revenueAccountCode,
        description: svc.name,
        unitPrice: String(svc.unitPrice),
        annualTarget: String(perMonth * 12),
        monthlyAmounts: Array(12).fill(perMonth),
        note: p.note,
        sortOrder: i + 1,
        sourceFileName: SOURCE,
        createdById: gm.id,
      });
    });

    await prisma.$transaction(async (tx) => {
      await tx.revenueTargetDetail.deleteMany({ where: { businessUnitId: unit.id, year } });
      if (details.length) await tx.revenueTargetDetail.createMany({ data: details });
      await tx.revenueTarget.deleteMany({ where: { businessUnitId: unit.id, year, revenueType: { not: TARGET_TYPE } } });
      for (let month = 1; month <= 12; month++) {
        await tx.revenueTarget.upsert({
          where: { businessUnitId_year_month_revenueType: { businessUnitId: unit.id, year, month, revenueType: TARGET_TYPE } },
          update: { amount: String(monthlyTarget), updatedById: gm.id },
          create: { businessUnitId: unit.id, year, month, revenueType: TARGET_TYPE, amount: String(monthlyTarget), createdById: gm.id, updatedById: gm.id },
        });
      }
    });
    console.log(
      `${unitCode} ${year}: ${details.length} rincian, target ${monthlyTarget.toLocaleString('id-ID')}/bulan`
    );
  }
}

main()
  .catch((e) => {
    console.error('Gagal mengisi target demo:', e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
