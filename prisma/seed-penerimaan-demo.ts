import 'dotenv/config';
import { requireDemoDatabase } from './seeds/require-demo-db.js';
import { PrismaClient } from '@prisma/client';
import { computePtnbhRevenueTax } from '../apps/api/src/modules/revenue/tax-engine.js';

/**
 * Data DEMO Penerimaan supaya Dashboard, Laporan Periodik, Rekap Sumber Bayar, dan Aging Piutang terlihat terisi.
 *
 * Isi (per unit operasional, Januari s.d. hari ini di tahun yang dipilih):
 * - Buku Harian Final: 5 sampai 9 catatan per unit per bulan, total sekitar 55% sampai 115% target bulan itu.
 *   Campuran sumber bayar (Transfer, QRIS, Debit, Kredit, Tunai), sebagian Internal UT, sebagian Adhoc.
 * - Invoice terbuka (piutang): Eksternal dengan umur belum jatuh tempo, 1-30, 31-60, 61-90, dan >90 hari,
 *   ditambah satu piutang Internal UT per unit.
 *
 * Aman dijalankan ulang: data demo lama dari skrip ini (idempotencyKey SEED_PENERIMAAN_DEMO_*, invoice DEMO-INV/*)
 * dihapus lalu dibuat ulang. Data lain tidak disentuh. Tidak membuat jurnal, jadi Pembukuan/GL tidak ikut berubah.
 * Target tidak dibuat di sini: kalau target belum ada, jalankan npm run db:seed:target-demo.
 *
 * Jalankan: npm run db:seed:penerimaan-demo            (tahun berjalan)
 *           npm run db:seed:penerimaan-demo -- 2026    (tahun tertentu)
 *           npm run db:seed:penerimaan-demo -- --hapus (hanya menghapus data demo skrip ini)
 */
const prisma = new PrismaClient();

const KEY_PREFIX = 'SEED_PENERIMAAN_DEMO_';
const BH_PREFIX = 'DEMO-BH/';
const INV_PREFIX = 'DEMO-INV/';
const UNIT_CODES = ['BU-MICE', 'BU-TCI', 'BU-ITS', 'BU-KLINIK'];
/** Target cadangan per bulan kalau target unit belum ada di database. */
const FALLBACK_TARGET: Record<string, number> = { 'BU-MICE': 89_000_000, 'BU-TCI': 38_000_000, 'BU-ITS': 170_000_000, 'BU-KLINIK': 45_000_000 };
const SOURCE_TO_METHOD: Record<string, string> = { TRANSFER: 'BANK_TRANSFER', QRIS: 'QRIS', DEBIT: 'EDC_DEBIT', KREDIT: 'EDC_CREDIT', TUNAI: 'CASH' };
const ADHOC_NAMES = ['Sewa Aula Tambahan', 'Jasa Dokumentasi Acara', 'Sewa Peralatan Multimedia', 'Pendampingan Teknis Tambahan', 'Paket Konsumsi Tambahan'];
const PAYERS_PERORANGAN = ['Indra Gunawan', 'Siti Rahmawati', 'Budi Santoso', 'Dewi Lestari', 'Agus Prasetyo', 'Rina Marlina', 'Fajar Nugroho', 'Maya Sari'];

/** PRNG sederhana dengan seed tetap supaya hasil seeder sama setiap kali dijalankan. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

async function clearDemo() {
  const payments = await prisma.payment.findMany({ where: { idempotencyKey: { startsWith: KEY_PREFIX } }, select: { id: true } });
  const invoices = await prisma.customerInvoice.findMany({ where: { docNumber: { startsWith: INV_PREFIX } }, select: { id: true } });
  const payIds = payments.map((p) => p.id);
  const invIds = invoices.map((i) => i.id);
  await prisma.payment.deleteMany({ where: { id: { in: payIds } } }); // sumber bayar ikut terhapus (cascade)
  await prisma.invoiceInstallment.deleteMany({ where: { customerInvoiceId: { in: invIds } } });
  await prisma.customerInvoiceLine.deleteMany({ where: { customerInvoiceId: { in: invIds } } });
  await prisma.customerInvoice.deleteMany({ where: { id: { in: invIds } } });
  console.log(`Data demo lama dihapus: ${payIds.length} Buku Harian, ${invIds.length} invoice.`);
}

async function main() {
  requireDemoDatabase();
  const args = process.argv.slice(2);
  await clearDemo();
  if (args.includes('--hapus')) return;

  const today = new Date();
  const year = Number(args.find((a) => /^\d{4}$/.test(a)) ?? today.getFullYear());
  if (!Number.isInteger(year) || year < 2020 || year > today.getFullYear()) throw new Error(`Tahun tidak valid: ${year}`);
  const lastMonth = year === today.getFullYear() ? today.getMonth() + 1 : 12;

  const bendahara = await prisma.user.findFirst({ where: { roleCode: 'BENDAHARA', isActive: true }, select: { id: true, fullName: true } });
  if (!bendahara) throw new Error('User Bendahara belum ada. Jalankan npm run db:seed dulu.');
  const bank = await prisma.bankAccount.findFirst({ where: { domain: 'PENERIMAAN', isActive: true }, select: { id: true } });
  const customers = await prisma.customer.findMany({
    where: { dataComplete: true },
    select: { id: true, name: true, taxCollectorProfile: true, category: true },
  });
  const internalCustomer = customers.find((c) => c.taxCollectorProfile === 'INTERNAL_UT');
  const businessCustomers = customers.filter((c) => c.taxCollectorProfile !== 'INTERNAL_UT' && c.category === 'BISNIS');
  if (!businessCustomers.length) throw new Error('Master Pelanggan Bisnis belum ada. Jalankan npm run db:seed dulu.');

  let bhCount = 0;
  let invCount = 0;
  for (const [ui, unitCode] of UNIT_CODES.entries()) {
    const unit = await prisma.businessUnit.findUnique({ where: { code: unitCode }, select: { id: true, code: true } });
    if (!unit) {
      console.warn(`Lewati ${unitCode}: unit tidak ditemukan.`);
      continue;
    }
    const staff = await prisma.user.findFirst({ where: { roleCode: 'STAFF_UNIT', businessUnitId: unit.id, isActive: true }, select: { id: true, fullName: true } });
    const products = await prisma.productService.findMany({
      where: { businessUnitId: unit.id, isActive: true, revenueAccountCode: { startsWith: '4' } },
      select: { id: true, name: true, revenueAccountCode: true, taxScheme: true, taxInclusive: true },
      orderBy: { sku: 'asc' },
      take: 12,
    });
    if (!products.length) {
      console.warn(`Lewati ${unitCode}: Tarif Layanan unit belum ada.`);
      continue;
    }
    const targets = await prisma.revenueTarget.findMany({ where: { businessUnitId: unit.id, year }, select: { month: true, amount: true } });
    const targetOf = (m: number) => Number(targets.filter((t) => t.month === m).reduce((s, t) => s + Number(t.amount), 0)) || FALLBACK_TARGET[unitCode];
    const rand = rng(year * 100 + ui + 7);
    const pick = <T,>(arr: T[]) => arr[Math.floor(rand() * arr.length)];
    const receiver = staff ?? { id: bendahara.id, fullName: bendahara.fullName };

    // 1. Buku Harian Final per bulan.
    for (let month = 1; month <= lastMonth; month++) {
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const maxDay = year === today.getFullYear() && month === lastMonth ? today.getDate() : daysInMonth;
      // Bulan berjalan baru sebagian; bulan lalu bervariasi di sekitar target.
      const ratio = month === lastMonth && year === today.getFullYear() ? 0.25 + 0.4 * (maxDay / daysInMonth) : 0.55 + rand() * 0.6;
      const totalMonth = targetOf(month) * ratio;
      const n = 5 + Math.floor(rand() * 5);
      const weights = Array.from({ length: n }, () => 0.4 + rand());
      const wSum = weights.reduce((a, b) => a + b, 0);

      for (let i = 0; i < n; i++) {
        const amount = Math.max(50_000, Math.round((totalMonth * weights[i]) / wSum / 1000) * 1000);
        const day = 1 + Math.floor(rand() * maxDay);
        const date = new Date(Date.UTC(year, month - 1, day));
        const roll = rand();
        const isInternal = Boolean(internalCustomer) && roll < 0.15;
        const isAdhoc = !isInternal && roll > 0.9;
        const prod = pick(products);
        const customer = isInternal ? internalCustomer! : rand() < 0.6 ? pick(businessCustomers) : null;
        const payerName = customer ? customer.name : pick(PAYERS_PERORANGAN);
        const srcRoll = rand();
        const source = isInternal ? 'TRANSFER' : srcRoll < 0.5 ? 'TRANSFER' : srcRoll < 0.7 ? 'QRIS' : srcRoll < 0.8 ? 'DEBIT' : srcRoll < 0.88 ? 'KREDIT' : 'TUNAI';
        const coa = prod.revenueAccountCode;
        // Adhoc memakai COA layanan yang sama, jadi skema pajaknya sama dengan layanan itu.
        const taxScheme = prod.taxScheme;
        const collector = isInternal ? 'INTERNAL_UT' : customer?.taxCollectorProfile || 'FP_040_UMUM';
        const tax = computePtnbhRevenueTax({ amountAfterDiscount: amount, taxScheme, taxInclusive: true, taxCollectorProfile: collector });
        const seq = `${unit.code.replace('BU-', '')}/${year}${pad(month)}/${pad(i + 1, 3)}`;
        const approvedAt = new Date(date.getTime() + 2 * 86_400_000);

        await prisma.payment.create({
          data: {
            receiptNumber: `${BH_PREFIX}${seq}`,
            receiptType: 'LANGSUNG',
            paymentStage: 'PELUNASAN',
            businessUnitId: unit.id,
            customerId: customer?.id ?? null,
            bankAccountId: source === 'TUNAI' ? null : bank?.id ?? null,
            paymentDate: date,
            depositDate: date,
            method: SOURCE_TO_METHOD[source],
            payerName,
            activityTitle: isAdhoc ? `Kegiatan tambahan ${payerName}` : `${prod.name} - ${payerName}`,
            rincianLabel: isAdhoc ? pick(ADHOC_NAMES) : prod.name,
            productServiceId: isAdhoc ? null : prod.id,
            isAdhoc,
            revenueType: isInternal ? 'INTERNAL_UT' : 'EKSTERNAL',
            subCategory: isInternal ? 'Internal UT' : 'Eksternal',
            revenueAccountCode: coa,
            taxScheme: tax.taxScheme,
            taxInclusive: tax.taxInclusive,
            taxCollectorProfile: tax.taxCollectorProfile,
            brutoDocumentAmount: money(tax.brutoDocumentAmount),
            nilaiJual: money(tax.nilaiJual),
            dppPb1: money(tax.dppPb1),
            dppPpn: money(tax.dppPpn),
            dppPph: money(tax.dppPph),
            ppnAmount: money(tax.ppnAmount),
            pph42Amount: money(tax.pph42Amount),
            pph23Amount: money(tax.pph23Amount),
            pph23Rate15Amount: money(tax.pph23Rate15Amount),
            pph21Amount: money(tax.pph21Amount),
            pb1Amount: money(tax.pb1Amount),
            grossAmount: money(amount),
            netAmount: money(amount),
            referenceNo: `${BH_PREFIX}${seq}`,
            idempotencyKey: `${KEY_PREFIX}${seq}`,
            status: 'CONFIRMED',
            approvalStatus: 'APPROVED',
            approvedById: bendahara.id,
            approvedByName: bendahara.fullName,
            approvedAt,
            unitVerifiedAt: approvedAt,
            receivedById: receiver.id,
            receivedByName: receiver.fullName,
            notes: 'Data demo (seed-penerimaan-demo)',
            isDemoData: true,
            createdAt: date,
            sourceLines: { create: [{ source, amount: money(amount), createdAt: date }] },
          },
        });
        bhCount++;
      }
    }

    // 2. Piutang terbuka: umur bervariasi untuk Aging Piutang, plus satu piutang Internal UT.
    const ages = [-10, 12, 45, 75, 120]; // hari lewat jatuh tempo (negatif = belum jatuh tempo)
    const invPlan = [
      ...ages.map((overdue, k) => ({ overdue, internal: false, k })),
      ...(internalCustomer ? [{ overdue: 20, internal: true, k: ages.length }] : []),
    ];
    for (const { overdue, internal, k } of invPlan) {
      const prod = products[k % products.length];
      const customer = internal ? internalCustomer! : businessCustomers[(ui + k) % businessCustomers.length];
      const amount = Math.round((targetOf(lastMonth) * (0.04 + rand() * 0.08)) / 1000) * 1000;
      const due = new Date(today.getTime() - overdue * 86_400_000);
      const issue = new Date(due.getTime() - 14 * 86_400_000);
      const collector = internal ? 'INTERNAL_UT' : customer.taxCollectorProfile || 'FP_040_UMUM';
      const tax = computePtnbhRevenueTax({ amountAfterDiscount: amount, taxScheme: prod.taxScheme, taxInclusive: true, taxCollectorProfile: collector });
      const docNumber = `${INV_PREFIX}${unit.code.replace('BU-', '')}/${pad(k + 1, 3)}`;
      await prisma.customerInvoice.create({
        data: {
          docNumber,
          customerId: customer.id,
          businessUnitId: unit.id,
          activityTitle: `${prod.name} - ${customer.name}`,
          rincianLabel: prod.name,
          revenueAccountCode: prod.revenueAccountCode,
          taxScheme: tax.taxScheme,
          taxInclusive: true,
          taxCollectorProfile: collector,
          subCategory: internal ? 'Internal UT' : 'Umum',
          issueDate: issue,
          dueDate: due,
          subtotal: money(amount),
          nilaiJual: money(tax.nilaiJual),
          dppPb1: money(tax.dppPb1),
          dppPpn: money(tax.dppPpn),
          dppPph: money(tax.dppPph),
          ppnAmount: money(tax.ppnAmount),
          pph42Amount: money(tax.pph42Amount),
          pph23Amount: money(tax.pph23Amount),
          pb1Amount: money(tax.pb1Amount),
          taxAmount: money(tax.ppnAmount + tax.pb1Amount),
          totalAmount: money(amount),
          netReceivableAmount: money(amount),
          balanceDue: money(amount),
          status: overdue > 0 ? 'OVERDUE' : 'ISSUED',
          approvalStatus: 'APPROVED',
          approvedById: bendahara.id,
          approvedByName: bendahara.fullName,
          approvedAt: issue,
          bankAccountId: bank?.id ?? null,
          createdById: receiver.id,
          createdByName: receiver.fullName,
          notes: 'Data demo (seed-penerimaan-demo)',
          isDemoData: true,
          createdAt: issue,
          lines: { create: [{ description: prod.name, quantity: '1.00', unitPrice: money(amount), taxAmount: '0.00', lineTotal: money(amount) }] },
        },
      });
      invCount++;
    }
  }
  console.log(`Selesai: ${bhCount} Buku Harian Final (Jan s.d. ${pad(lastMonth)}/${year}) dan ${invCount} invoice piutang terbuka.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
