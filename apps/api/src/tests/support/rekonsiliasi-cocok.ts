import crypto from 'node:crypto';
import { prisma } from '../../shared/prisma.js';

/**
 * Bantuan tes: sejak FIN-32, pendapatan harian hanya bisa difinalisasi kalau rekonsiliasi tiga sumber Cocok.
 * Fungsi ini menyiapkan data Cocok langsung di database untuk tes tiket lain yang perlu memfinalisasi:
 * invoice disetujui dengan nominal sama, faktur pajak sesuai invoice, mutasi bank per sumber non-Tunai,
 * dan Tunai ditandai Cocok. Panggil `cleanupRekonsiliasiCocok` setelah catatan pendapatan dihapus.
 */
const created = { invoiceIds: [] as string[], importIds: [] as string[] };

export async function makeRekonsiliasiCocok(paymentId: string) {
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { sourceLines: true } });
  const customer = await prisma.customer.findFirstOrThrow();
  const tag = crypto.randomBytes(5).toString('hex');

  const invoice = await prisma.customerInvoice.create({
    data: {
      docNumber: `UJI-FIN32-INV-${tag}`,
      customerId: customer.id,
      businessUnitId: payment.businessUnitId!,
      dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      subtotal: payment.grossAmount,
      dppPpn: payment.dppPpn,
      ppnAmount: payment.ppnAmount,
      taxAmount: payment.ppnAmount,
      totalAmount: payment.grossAmount,
      balanceDue: payment.grossAmount,
      status: 'ISSUED',
      approvalStatus: 'APPROVED',
      createdById: 'uji-fin32',
      createdByName: 'Uji FIN-32',
      fakturPajak: {
        create: {
          nomorFaktur: `0100000${BigInt('0x' + tag).toString().padStart(13, '0').slice(-13)}`,
          tanggalFaktur: payment.paymentDate,
          dpp: payment.dppPpn,
          ppn: payment.ppnAmount,
          createdById: 'uji-fin32',
          createdByName: 'Uji FIN-32',
          updatedById: 'uji-fin32',
          updatedByName: 'Uji FIN-32',
        },
      },
    },
  });
  created.invoiceIds.push(invoice.id);
  await prisma.payment.update({ where: { id: paymentId }, data: { customerInvoiceId: invoice.id } });

  const bankLines = payment.sourceLines.filter((l) => l.source !== 'TUNAI');
  if (bankLines.length) {
    const account = await prisma.bankAccount.findFirstOrThrow({ where: { domain: 'PENERIMAAN', isActive: true } });
    const imp = await prisma.bankStatementImport.create({
      data: {
        importNumber: `UJI-FIN32-IMP-${tag}`,
        bankAccountId: account.id,
        periodLabel: 'Uji FIN-32',
        fileName: 'uji-fin32.csv',
        totalLines: bankLines.length,
        matchedCount: bankLines.length,
        importedById: 'uji-fin32',
        importedByName: 'Uji FIN-32',
      },
    });
    created.importIds.push(imp.id);
    for (const l of bankLines) {
      await prisma.bankStatementLine.create({
        data: {
          importId: imp.id,
          bankAccountId: account.id,
          transactionDate: payment.paymentDate,
          description: `Uji ${payment.receiptNumber} ${l.source}`,
          referenceNo: `UJI-${tag}-${l.source}`,
          direction: 'CREDIT',
          amount: l.amount,
          fingerprint: `uji-fin32-${tag}-${l.source}`,
          matchStatus: 'MATCHED',
          matchedEntityType: 'PaymentSourceLine',
          matchedEntityId: l.id,
          matchedDocNumber: payment.receiptNumber,
        },
      });
    }
  }
  await prisma.paymentSourceLine.updateMany({
    where: { paymentId, source: 'TUNAI' },
    data: { cashCheckStatus: 'COCOK', cashCheckedById: 'uji-fin32', cashCheckedByName: 'Uji FIN-32', cashCheckedAt: new Date() },
  });
  return invoice;
}

export async function cleanupRekonsiliasiCocok() {
  await prisma.bankStatementImport.deleteMany({ where: { id: { in: created.importIds } } });
  await prisma.payment.updateMany({ where: { customerInvoiceId: { in: created.invoiceIds } }, data: { customerInvoiceId: null } });
  await prisma.customerInvoice.deleteMany({ where: { id: { in: created.invoiceIds } } });
  created.invoiceIds.length = 0;
  created.importIds.length = 0;
}
