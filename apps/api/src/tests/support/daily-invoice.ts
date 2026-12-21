import crypto from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../shared/prisma.js';

/**
 * Catatan pendapatan harian baru bisa dikirim setelah invoice dilengkapi (Lengkapi Invoice).
 * Helper ini membuat invoice uji yang sudah disetujui dengan nominal, COA, dan skema pajak yang sama
 * dengan catatan, lalu menautkannya lewat endpoint link-invoice dengan token Staf Unit.
 */
const createdInvoiceIds: string[] = [];

export async function linkTestInvoice(staffToken: string, paymentId: string) {
  const p = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (p.customerInvoiceId) return p.customerInvoiceId;
  // Jenis invoice mengikuti jenis catatan: Internal UT ke Satker Internal UT, Eksternal ke pelanggan Eksternal.
  const internal = p.revenueType === 'INTERNAL_UT';
  const customer = await prisma.customer.findFirstOrThrow({
    where: internal ? { taxCollectorProfile: 'INTERNAL_UT' } : { dataComplete: true, taxCollectorProfile: { not: 'INTERNAL_UT' } },
    select: { id: true },
  });
  const inv = await prisma.customerInvoice.create({
    data: {
      docNumber: `UJI-LINK-${crypto.randomBytes(6).toString('hex')}`,
      customerId: customer.id,
      businessUnitId: p.businessUnitId!,
      dueDate: new Date('2026-12-31T00:00:00.000Z'),
      subtotal: p.grossAmount,
      taxAmount: '0.00',
      totalAmount: p.grossAmount,
      balanceDue: p.grossAmount,
      status: 'ISSUED',
      approvalStatus: 'APPROVED',
      revenueAccountCode: p.revenueAccountCode,
      taxScheme: p.taxScheme ?? 'PPN12_PMK131',
      taxCollectorProfile: internal ? 'INTERNAL_UT' : 'FP_040_UMUM',
      createdById: 'uji',
      createdByName: 'Uji',
    },
  });
  createdInvoiceIds.push(inv.id);
  const res = await request(app)
    .post(`/api/v1/revenue/daily-revenues/${paymentId}/link-invoice`)
    .set('Authorization', `Bearer ${staffToken}`)
    .send({ customerInvoiceId: inv.id });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return inv.id;
}

/** Panggil di afterAll setelah catatan harian uji dihapus. */
export async function cleanupTestInvoices() {
  if (createdInvoiceIds.length === 0) return;
  await prisma.payment.updateMany({ where: { customerInvoiceId: { in: createdInvoiceIds } }, data: { customerInvoiceId: null } });
  await prisma.customerInvoice.deleteMany({ where: { id: { in: createdInvoiceIds } } });
  createdInvoiceIds.length = 0;
}
